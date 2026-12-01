import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

// Disposable local queue only: real signed actor/service RPCs, no provider send.
// App standing is a source-state fixture, not Auth revocation or account deletion.
export async function verifyDeletionNotificationBoundary({ admin, actor, accountId, container, rpc, sql, literal }) {
  assert.equal(container, 'supabase_db_orthodox-routes');
  const sourceId = randomUUID(); const operationKeys = []; let subscriptionId;
  const key = () => { const id = randomUUID(); operationKeys.push(id); return id; };
  const profile = JSON.parse(sql(`select jsonb_build_object('status', status, 'updated_at', updated_at, 'deleted_at', deleted_at)
    from app.account where id = ${literal(accountId)}::uuid;`));
  const preference = sql(`select to_jsonb(item) from private.notification_preference as item where account_id = ${literal(accountId)}::uuid;`);
  const identitySource = JSON.parse(sql(`select jsonb_build_object('deleted_at', deleted_at, 'updated_at', updated_at)
    from auth.users where id = ${literal(accountId)}::uuid;`));
  const processes = [];
  const launch = (statement, hold = false) => {
    const child = spawn('docker', ['exec', '-i', container, 'psql', '-U', 'postgres', '-d', 'postgres',
      '-v', 'ON_ERROR_STOP=1', '-At', '-f', '-'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, timeout: 15_000 });
    let output = ''; child.stdout.on('data', (value) => { output += value; }); child.stderr.resume(); child.stdin.on('error', () => {});
    const done = new Promise((resolve) => { child.once('error', () => resolve(-1)); child.once('close', resolve); });
    if (hold) child.stdin.write(`${statement}\n`); else child.stdin.end(statement);
    const process = { child, done, get output() { return output; } }; processes.push(process); return process;
  };
  const finish = (process, commit = false) => {
    if (process && !process.child.stdin.writableEnded && !process.child.stdin.destroyed) process.child.stdin.end(`${commit ? 'commit' : 'rollback'};\n`);
  };
  const wait = async (condition) => {
    const deadline = performance.now() + 5000;
    while (performance.now() < deadline) {
      if (sql(`select (${condition});`) === 't') return;
      await delay(40);
    }
    throw new Error('The exact notification lifecycle concurrency barrier was not observed.');
  };
  const idle = (name) => `exists(select 1 from pg_stat_activity where application_name = ${literal(name)} and state = 'idle in transaction')`;
  const restore = () => sql(`update app.account set status = ${literal(profile.status)}, updated_at = ${literal(profile.updated_at)}::timestamptz,
    deleted_at = ${profile.deleted_at ? `${literal(profile.deleted_at)}::timestamptz` : 'null'} where id = ${literal(accountId)}::uuid;
    update auth.users set deleted_at = ${identitySource.deleted_at ? `${literal(identitySource.deleted_at)}::timestamptz` : 'null'},
      updated_at = ${literal(identitySource.updated_at)}::timestamptz where id = ${literal(accountId)}::uuid;`);
  const standing = (value) => sql(value === 'auth_deleted'
    ? `update auth.users set deleted_at = clock_timestamp() where id = ${literal(accountId)}::uuid;`
    : `set lock_timeout = '2s'; update app.account set status = ${literal(value)},
      deleted_at = ${value === 'deleted' ? 'clock_timestamp()' : 'null'} where id = ${literal(accountId)}::uuid;`);
  const fixture = `recipient_account_id = ${literal(accountId)}::uuid and object_public_id = ${literal(sourceId)}::uuid`;
  const remove = () => sql(`delete from app.notification where ${fixture};`);
  const create = (event = 'ride.response.received') => sql(`select app.create_notification(${literal(accountId)}::uuid,
    ${literal(event)}, 'account', ${literal(sourceId)}::uuid, '/trips', 'notifications.update', '{}'::jsonb, 99);`);
  const claim = (mode = 'v3', channel = 'web_push') => rpc(admin,
    mode === 'v1' ? 'notification_worker_claim_jobs' : mode === 'v2' ? 'notification_worker_claim_jobs_v2' : 'notification_worker_claim_job_v3',
    { p_lease_token: randomUUID(), ...(mode === 'v3' ? {} : { p_limit: 1 }), ...(mode === 'v1' ? {} : { p_channels: [channel] }) });
  const empty = (mode, value) => mode === 'v3' ? value === null : Array.isArray(value) && value.length === 0;
  const paths = [['v1', 'web_push'], ['v2', 'email'], ['v2', 'web_push'], ['v3', 'email'], ['v3', 'web_push']];
  const prepare = async (channel) => {
    restore(); remove();
    await rpc(actor, 'update_notification_preference', { p_client_key: key(),
      p_ride_email_enabled: channel === 'email', p_web_push_enabled: channel === 'web_push' });
    create();
  };
  const privateSource = () => sql(`select md5(jsonb_build_object('preference', (select to_jsonb(item) from private.notification_preference as item
      where account_id = ${literal(accountId)}::uuid), 'subscriptions', (select jsonb_agg(to_jsonb(item) order by id)
      from private.push_subscription as item where account_id = ${literal(accountId)}::uuid),
      'destinations', (select jsonb_agg(to_jsonb(item) order by delivery_id) from private.notification_destination as item
        where delivery_id in (select delivery.id from app.notification_delivery as delivery join app.notification as notification
          on notification.id = delivery.notification_id where ${fixture})))::text);`);
  try {
    const subscription = await rpc(actor, 'upsert_push_subscription', { p_client_key: key(),
      p_endpoint: `https://push.example.test/deletion-${sourceId}`, p_device_label: 'Synthetic deletion boundary',
      p_p256dh_key: 'A'.repeat(43), p_auth_key: 'B'.repeat(22), p_vapid_key_version: 1 });
    subscriptionId = subscription.subscription_id;
    for (const [mode, channel] of paths) {
      await prepare(channel); standing('restricted');
      assert.equal(create() !== '', true, 'Restricted recipient lost ordinary notification production.');
      const restricted = await claim(mode, channel);
      assert.equal(mode === 'v3' ? restricted?.channel === channel : restricted.length === 1 && restricted[0].channel === channel, true);
    }
    for (const state of ['deleting', 'deleted', 'auth_deleted']) for (const [mode, channel] of paths) {
      await prepare(channel); const source = privateSource(); standing(state);
      if (state !== 'auth_deleted') {
        const identity = await actor.auth.getUser(); assert.equal(Boolean(identity.error), false); assert.equal(identity.data.user?.id === accountId, true);
      }
      // Print only Booleans/hashes, never transient destination/keys or job data.
      assert.equal(empty(mode, await claim(mode, channel)), true, 'Unavailable recipient retained a fresh notification handoff.');
      assert.equal(create() === '', true, 'Unavailable recipient retained notification production.');
      assert.equal(privateSource(), source, 'Lifecycle refusal changed subscription/preference/private destination source.');
      assert.equal(sql(`select count(*) from app.notification where ${fixture};`), '1');
    }

    // The existing mandatory security-email exception survives ordinary opt-out
    // for a restricted account, but never overrides deletion standing.
    for (const state of ['restricted', 'deleting']) {
      await prepare('web_push'); remove(); create('account.security.phone_changed'); standing(state);
      const mandatory = await claim('v3', 'email');
      assert.equal(state === 'restricted' ? mandatory?.channel === 'email' : mandatory === null, true);
    }
    // Synthetic acceptance source only, not a provider delivery claim. Recovery
    // must keep its known accepted fact and avoid a resend even at the ceiling.
    await prepare('web_push');
    sql(`update app.notification_delivery as delivery set state = 'claimed', sent_at = clock_timestamp(), attempt_count = 5
      from app.notification as notification where notification.id = delivery.notification_id and ${fixture};
      update app.outbox_job as job set state = 'claimed', attempt_count = 5, lock_owner = ${literal(randomUUID())}::uuid,
        lock_deadline = clock_timestamp() - interval '1 second', completed_at = null
      from app.notification_delivery as delivery join app.notification as notification on notification.id = delivery.notification_id
      where job.payload_reference = delivery.id and ${fixture};`);
    const acceptedAt = () => sql(`select delivery.sent_at from app.notification_delivery as delivery join app.notification as notification
      on notification.id = delivery.notification_id where ${fixture};`);
    const accepted = acceptedAt(); standing('deleting'); assert.equal((await claim()) === null, true);
    assert.equal(acceptedAt(), accepted);
    assert.equal(sql(`select job.state from app.outbox_job as job join app.notification_delivery as delivery on delivery.id = job.payload_reference
      join app.notification as notification on notification.id = delivery.notification_id where ${fixture};`), 'sent');

    // Producer must wait for the account writer and use committed standing.
    await prepare('web_push');
    const writerName = `notify-delete-${randomUUID()}`, creatorName = `notify-create-${randomUUID()}`;
    const writer = launch(`begin; set application_name = ${literal(writerName)};
      update app.account set status = 'deleting', deleted_at = null where id = ${literal(accountId)}::uuid;`, true);
    await wait(idle(writerName));
    const creator = launch(`set application_name = ${literal(creatorName)};
      select case when app.create_notification(${literal(accountId)}::uuid, 'ride.response.received', 'account',
        ${literal(sourceId)}::uuid, '/trips', 'notifications.update', '{}'::jsonb, 99) is null then 'REFUSED' else 'HANDED_OUT' end;`);
    await wait(`exists(select 1 from pg_stat_activity as waiter join pg_stat_activity as holder
      on holder.pid = any(pg_blocking_pids(waiter.pid)) where waiter.application_name = ${literal(creatorName)}
      and holder.application_name = ${literal(writerName)})`);
    finish(writer, true); assert.equal(await writer.done, 0); assert.equal(await creator.done, 0);
    assert.equal(creator.output.includes('REFUSED'), true); assert.equal(sql(`select count(*) from app.notification where ${fixture};`), '1');

    // Actual legacy/current HTTP claims wait on the exact delivery row. The App
    // writer must commit during that wait, without a new worker source lock.
    for (const [mode, channel] of paths) {
      await prepare(channel);
      const gateName = `notify-gate-${randomUUID()}`;
      const gate = launch(`begin; set application_name = ${literal(gateName)};
        select delivery.id from app.notification_delivery as delivery join app.notification as notification
          on notification.id = delivery.notification_id where ${fixture} for update of delivery;`, true);
      await wait(idle(gateName)); const pending = claim(mode, channel);
      try {
        await wait(`exists(select 1 from pg_stat_activity as waiter join pg_stat_activity as holder
          on holder.pid = any(pg_blocking_pids(waiter.pid)) where holder.application_name = ${literal(gateName)}
          and waiter.query like '%notification_worker_claim%')`);
        standing('deleting'); finish(gate, true);
        assert.equal(empty(mode, await pending), true, 'Post-delivery-wait handoff used stale recipient standing.');
      } finally { finish(gate); await gate.done; await pending; }
    }
    // The selected email bridge has a separate Auth-source wait after the legacy
    // helper returned its row. Its final check must be fresh as well.
    await prepare('email');
    const authGateName = `notify-auth-${randomUUID()}`;
    const authGate = launch(`begin; set application_name = ${literal(authGateName)};
      select id from auth.users where id = ${literal(accountId)}::uuid for update;`, true);
    await wait(idle(authGateName)); const pendingEmail = claim('v3', 'email');
    try {
      await wait(`exists(select 1 from pg_stat_activity as waiter join pg_stat_activity as holder
        on holder.pid = any(pg_blocking_pids(waiter.pid)) where holder.application_name = ${literal(authGateName)}
        and waiter.query like '%notification_worker_claim_job_v3%')`);
      standing('deleting'); finish(authGate, true);
      assert.equal((await pendingEmail) === null, true, 'Post-Auth-wait handoff used stale recipient standing.');
    } finally { finish(authGate); await authGate.done; await pendingEmail; }
    restore(); remove();

    const definitions = () => sql(`select jsonb_agg(jsonb_build_object('oid', oid, 'body', md5(pg_get_functiondef(oid)),
      'acl', proacl::text, 'mode', provolatile, 'definer', prosecdef, 'config', proconfig) order by oid) from pg_proc where oid in (
      'app.notification_recipient_available(uuid,uuid)'::regprocedure,
      'app.create_notification(uuid,text,text,uuid,text,text,jsonb,integer)'::regprocedure,
      'ops.claim_notification_jobs(uuid,integer)'::regprocedure, 'ops.claim_notification_jobs_v2(uuid,integer,text[])'::regprocedure,
      'api.notification_worker_claim_jobs(uuid,integer)'::regprocedure, 'api.notification_worker_claim_jobs_v2(uuid,integer,text[])'::regprocedure,
      'api.notification_worker_claim_job_v3(uuid,text[])'::regprocedure);`);
    const expected = definitions();
    const migration = (name) => readFileSync(new URL(`../supabase/migrations/${name}.sql`, import.meta.url), 'utf8');
    const guard = migration('20261201120000_deletion_notification_boundary');
    sql(guard); assert.equal(definitions(), expected);
    sql(`${migration('20261019150000_notification_delivery_deadlines')}
      ${migration('20261020130000_verified_email_binding')} ${migration('20261029120000_notification_preference_handoff')}
      ${migration('20261201110000_auth_deleted_identity_boundary')} ${guard}`);
    assert.equal(definitions(), expected);
    for (const role of ['anon', 'authenticated', 'service_role', 'orthodox_routes_church_operator']) {
      assert.equal(sql(`select has_function_privilege(${literal(role)}, 'app.notification_recipient_available(uuid,uuid)', 'EXECUTE');`), 'f');
    }
    assert.equal(sql(`select count(*) from pg_proc where oid = 'app.notification_recipient_available(uuid,uuid)'::regprocedure
      and provolatile = 'v' and not prosecdef and proconfig @> array['search_path=""'];`), '1');
    process.stdout.write('Deletion notification boundary verified: restricted positive access, deleting/deleted/Auth-deleted producer and legacy/current email/push handoff denial, causal producer/delivery/Auth waits, unchanged private source and composed migration/mode/ACL replay.\n');
  } finally {
    for (const process of processes) finish(process);
    await Promise.all(processes.map((process) => process.done));
    restore();
    remove();
    if (subscriptionId) sql(`delete from private.push_subscription where account_id = ${literal(accountId)}::uuid and public_id = ${literal(subscriptionId)}::uuid;`);
    sql(`update private.notification_preference as target set ride_email_enabled = original.ride_email_enabled,
      web_push_enabled = original.web_push_enabled, updated_at = original.updated_at
      from jsonb_populate_record(null::private.notification_preference, ${literal(preference)}::jsonb) as original
      where target.account_id = original.account_id;
      delete from private.notification_operation where actor_account_id = ${literal(accountId)}::uuid
        and client_key in (${operationKeys.map((id) => `${literal(id)}::uuid`).join(',') || 'null'});`);
  }
}
