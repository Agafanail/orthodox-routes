import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

// Dedicated source fixtures under an already signed disposable identity. No SMS
// provider, full deletion or actual Auth revocation is exercised by this verifier.
export async function verifyDeletionPhoneBoundary({ container, sql, rpc, client, admin, accountId }) {
  assert.equal(container, 'supabase_db_orthodox-routes');
  assert.match(accountId, /^[0-9a-f-]{36}$/);
  const ids = []; const processes = []; const pending = [];
  const profile = JSON.parse(sql(`select jsonb_build_object('status', status, 'updated_at', updated_at, 'deleted_at', deleted_at)
    from app.account where id = '${accountId}';`));
  const identity = JSON.parse(sql(`select jsonb_build_object('deleted_at', deleted_at, 'updated_at', updated_at)
    from auth.users where id = '${accountId}';`));
  const trigger = `phone_deletion_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const restore = () => sql(`update app.account set status = '${profile.status}', updated_at = '${profile.updated_at}'::timestamptz,
    deleted_at = ${profile.deleted_at ? `'${profile.deleted_at}'::timestamptz` : 'null'} where id = '${accountId}';
    update auth.users set deleted_at = ${identity.deleted_at ? `'${identity.deleted_at}'::timestamptz` : 'null'},
      updated_at = '${identity.updated_at}'::timestamptz where id = '${accountId}';`);
  const standing = (value) => sql(value === 'auth_deleted'
    ? `update auth.users set deleted_at = clock_timestamp() where id = '${accountId}';`
    : `set lock_timeout = '2s'; update app.account set status = '${value}',
        deleted_at = ${value === 'deleted' ? 'clock_timestamp()' : 'null'} where id = '${accountId}';`);
  const launch = (statement, hold = false) => {
    const child = spawn('docker', ['exec', '-i', container, 'psql', '-U', 'postgres', '-d', 'postgres',
      '-v', 'ON_ERROR_STOP=1', '-At', '-f', '-'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, timeout: 15_000 });
    let output = ''; child.stdout.on('data', (value) => { output += value; }); child.stderr.resume(); child.stdin.on('error', () => {});
    const done = new Promise((resolve) => { child.once('error', () => resolve(-1)); child.once('close', resolve); });
    if (hold) child.stdin.write(`${statement}\n`); else child.stdin.end(statement);
    const item = { child, done, get output() { return output; } }; processes.push(item); return item;
  };
  const finish = (item) => {
    if (item && !item.child.stdin.writableEnded && !item.child.stdin.destroyed) item.child.stdin.end('rollback;\n');
  };
  const wait = async (condition) => {
    const deadline = performance.now() + 5000;
    while (sql(`select (${condition});`) !== 't') {
      assert.equal(performance.now() < deadline, true, 'Phone deletion concurrency barrier was not observed.'); await delay(40);
    }
  };
  const modes = ['v1', 'v2', 'v3', 'target', 'batch'];
  const remove = () => { if (ids.length) sql(`delete from ops.phone_verification_attempt where account_id = '${accountId}'
    and id = any(array[${ids.map((id) => `'${id}'`).join(',')}]::uuid[]);`); };
  const prepare = (mode) => {
    restore(); remove(); const id = randomUUID(); ids.push(id);
    sql(`insert into ops.phone_verification_attempt(id, account_id, client_key, phone_e164, code_salt, code_digest,
      expires_at, sms_template_version, sms_language) values ('${id}', '${accountId}', '${randomUUID()}', '+390000000198',
      repeat('1', 32), app.phone_code_digest(repeat('1', 32), '123456'), clock_timestamp() + interval '10 minutes',
      ${mode === 'v1' ? '1' : '2'}, '${mode === 'v1' ? 'ru' : 'en'}');
      insert into ops.phone_verification_delivery(attempt_id, code, created_at)
        values ('${id}', '123456', clock_timestamp() - interval '1 day');`);
    return id;
  };
  const source = (id) => sql(`select md5(jsonb_build_object('attempt', to_jsonb(attempt),
    'code', material.code, 'created_at', material.created_at)::text) from ops.phone_verification_attempt as attempt
    join ops.phone_verification_delivery as material on material.attempt_id = attempt.id where attempt.id = '${id}';`);
  const claim = async (mode, id) => {
    const lease = randomUUID();
    if (mode === 'target' || mode === 'batch') return sql(`select exists(select 1 from ops.${mode === 'target'
      ? `claim_phone_verification_delivery_target('${id}', '${lease}')`
      : `claim_phone_verification_deliveries('${lease}', 1)`} as claimed where claimed.attempt_id = '${id}');`) === 't';
    const job = await rpc(admin, mode === 'v1' ? 'phone_worker_claim_delivery' : `phone_worker_claim_delivery_${mode}`,
      { p_attempt_id: id, p_lease_token: lease });
    return mode === 'v3' ? job !== null : job.length > 0;
  };
  try {
    for (const mode of modes) {
      const id = prepare(mode); standing('restricted');
      assert.equal(await claim(mode, id), true, 'Existing restricted delivery changed.');
    }
    for (const state of ['deleting', 'deleted', 'auth_deleted']) for (const mode of modes) {
      const id = prepare(mode); const before = source(id); standing(state);
      if (state !== 'auth_deleted') {
        const signed = await client.auth.getUser(); assert.equal(Boolean(signed.error), false); assert.equal(signed.data.user?.id === accountId, true);
      }
      assert.equal(await claim(mode, id), false, 'Deleting identity retained a fresh phone/code handoff.');
      assert.equal(source(id), before, 'Refused phone handoff changed source verification facts.');
    }

    // Pause each path inside its lease UPDATE, after any early lifecycle check.
    // The final fresh check must reject a lifecycle commit during that wait.
    for (const mode of modes) {
      const id = prepare(mode); const name = `phone-delete-${randomUUID()}`;
      sql(`create function private.${trigger}() returns trigger language plpgsql set search_path = '' as $fixture$
        begin perform pg_advisory_xact_lock(hashtextextended('${name}', 0)); return new; end $fixture$;
        revoke all on function private.${trigger}() from public, anon, authenticated, service_role;
        create trigger ${trigger} before update on ops.phone_verification_delivery for each row
          when (old.attempt_id = '${id}'::uuid) execute function private.${trigger}();`);
      const gate = launch(`begin; set application_name = '${name}'; select pg_advisory_xact_lock(hashtextextended('${name}', 0));`, true);
      let claimant; let result;
      try {
        await wait(`exists(select 1 from pg_stat_activity where application_name = '${name}' and state = 'idle in transaction')`);
        if (mode === 'target' || mode === 'batch') {
          const lease = randomUUID(); claimant = launch(`set application_name = '${name}-claim';
            select case when exists(select 1 from ops.${mode === 'target'
              ? `claim_phone_verification_delivery_target('${id}', '${lease}')`
              : `claim_phone_verification_deliveries('${lease}', 1)`} as claimed where claimed.attempt_id = '${id}')
              then 'HANDED_OUT' else 'REFUSED' end;`);
        } else { result = claim(mode, id); pending.push(result); }
        await wait(`exists(select 1 from pg_stat_activity as waiter join pg_stat_activity as holder
          on holder.pid = any(pg_blocking_pids(waiter.pid)) where holder.application_name = '${name}')`);
        standing('deleting'); finish(gate); assert.equal(await gate.done, 0);
        if (claimant) { assert.equal(await claimant.done, 0); assert.equal(claimant.output.includes('REFUSED'), true); }
        else assert.equal(await result, false, 'Post-lease-wait phone handoff used stale lifecycle.');
      } finally {
        finish(gate); await gate.done; if (claimant) await claimant.done; if (result) await result;
        sql(`drop trigger if exists ${trigger} on ops.phone_verification_delivery; drop function if exists private.${trigger}();`);
      }
    }
    const id = prepare('v3'); const name = `phone-attempt-delete-${randomUUID()}`;
    const gate = launch(`begin; set application_name = '${name}'; select id from ops.phone_verification_attempt where id = '${id}' for update;`, true);
    try {
      await wait(`exists(select 1 from pg_stat_activity where application_name = '${name}' and state = 'idle in transaction')`);
      const result = claim('v3', id); pending.push(result);
      await wait(`exists(select 1 from pg_stat_activity as waiter join pg_stat_activity as holder
        on holder.pid = any(pg_blocking_pids(waiter.pid)) where holder.application_name = '${name}')`);
      standing('deleting'); finish(gate); assert.equal(await gate.done, 0); assert.equal(await result, false);
    } finally { finish(gate); await gate.done; }
    for (const role of ['anon', 'authenticated', 'service_role', 'orthodox_routes_church_operator']) {
      assert.equal(sql(`select has_function_privilege('${role}', 'app.phone_delivery_subject_available(uuid)', 'EXECUTE');`), 'f');
    }
    assert.equal(sql(`select app.phone_delivery_subject_available(null) or app.phone_delivery_subject_available('${randomUUID()}');`), 'f');
    const definitions = () => sql(`select jsonb_agg(jsonb_build_object('oid', oid, 'body', md5(pg_get_functiondef(oid)),
      'acl', proacl::text, 'mode', provolatile, 'definer', prosecdef, 'config', proconfig) order by oid)
      from pg_proc where oid in ('app.phone_delivery_subject_available(uuid)'::regprocedure,
        'ops.claim_phone_verification_deliveries(uuid,integer)'::regprocedure,
        'ops.claim_phone_verification_delivery_target(uuid,uuid)'::regprocedure,
        'api.phone_worker_claim_delivery(uuid,uuid)'::regprocedure,
        'api.phone_worker_claim_delivery_v2(uuid,uuid)'::regprocedure,
        'api.phone_worker_claim_delivery_v3(uuid,uuid)'::regprocedure);`);
    const expected = definitions();
    const migration = readFileSync(new URL('../supabase/migrations/20261201140000_deletion_phone_boundary.sql', import.meta.url), 'utf8');
    sql(migration); assert.equal(definitions(), expected);
    sql(readFileSync(new URL('../supabase/migrations/20261019130000_phone_sms_languages.sql', import.meta.url), 'utf8')
      + readFileSync(new URL('../supabase/migrations/20261020110000_phone_delivery_deadlines.sql', import.meta.url), 'utf8') + migration);
    assert.equal(definitions(), expected);
    assert.equal(sql(`select count(*) from pg_proc where oid = 'app.phone_delivery_subject_available(uuid)'::regprocedure
      and provolatile = 'v' and not prosecdef and proconfig @> array['search_path=""'];`), '1');
    process.stdout.write('Deletion phone boundary verified: restricted positives, deleting/deleted/Auth-deleted refusal, current/legacy paths, actual lease/attempt waits, no worker source locks, unchanged source and composed migration/mode/ACL replay.\n');
  } finally {
    for (const item of processes) finish(item); await Promise.all(processes.map((item) => item.done));
    await Promise.allSettled(pending);
    sql(`drop trigger if exists ${trigger} on ops.phone_verification_delivery; drop function if exists private.${trigger}();`);
    restore(); remove();
  }
}
