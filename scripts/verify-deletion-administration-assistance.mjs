import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';

// Only the disposable owner verifier supplies this exact container/native login.
// Auth HTTP is real and loopback-only; no mailbox, operator or deletion is activated.
export async function verifyDeletionAdministrationAssistance({ sql, asyncSql, asOperator, literal, execute, container, waitForDatabaseCondition, replacementAccountId }) {
  assert.equal(container, 'supabase_db_orthodox-routes');
  const cli = spawnSync(process.execPath, [fileURLToPath(new URL('../node_modules/supabase/dist/supabase.js', import.meta.url)),
    'status', '--output', 'env'], { encoding: 'utf8' });
  assert.equal(cli.status, 0, 'The assistance verifier requires the CLI-local stack.');
  const configuration = new Map(cli.stdout.split(/\r?\n/).flatMap((line) => {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim()); return match ? [[match[1], match[2].replace(/^"|"$/g, '')]] : [];
  }));
  const url = configuration.get('API_URL'); const origin = new URL(url);
  assert.equal(origin.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(origin.hostname), true);
  const key = configuration.get('PUBLISHABLE_KEY') ?? configuration.get('ANON_KEY');
  const admin = createClient(url, configuration.get('SERVICE_ROLE_KEY'), { auth: { autoRefreshToken: false, persistSession: false } });
  const client = () => createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false } });
  const anonymous = client(); const subjects = [];
  const churchId = randomUUID(); const churchPublic = randomUUID(); const memberId = randomUUID(); const memberPublic = randomUUID();
  const password = `Synthetic-assistance-${randomUUID()}-Aa1!`;
  const invoke = (actor, name, args = {}) => actor.schema('api').rpc(name, args).abortSignal(AbortSignal.timeout(12_000));
  const rpc = async (actor, name, args = {}) => {
    const result = await invoke(actor, name, args); assert.equal(Boolean(result.error), false, `Assistance RPC failed: ${name}.`); return result.data;
  };
  const makeUser = async () => {
    const email = `deletion-assistance-${randomUUID()}@example.test`;
    const created = await admin.auth.admin.createUser({ email, password, email_confirm: true });
    assert.equal(Boolean(created.error), false); assert.equal(typeof created.data.user?.id, 'string');
    const id = created.data.user.id; subjects.push(id); const actor = client();
    const signed = await actor.auth.signInWithPassword({ email, password });
    assert.equal(Boolean(signed.error), false); assert.equal(Boolean(signed.data.session), true);
    await rpc(actor, 'create_account', { p_display_name: 'Synthetic Assistance Subject', p_preferred_language: 'uk', p_phone_e164: null });
    return { id, email, actor };
  };
  const request = (actor) => rpc(actor, 'request_deletion_administration_assistance', { p_church_id: churchPublic });
  const history = (actor) => rpc(actor, 'current_deletion_administration_assistance');
  const requestCount = () => sql(`select count(*) from ops.deletion_administration_assistance where church_id = ${literal(churchId)}::uuid;`);
  const auditCount = () => sql(`select count(*) from ops.audit_event where target_id = ${literal(churchPublic)}::uuid
    and action_type = 'church.administration_assistance_requested';`);
  let failureInstalled = false;
  try {
    const owner = await makeUser(); const other = await makeUser();
    sql(asOperator(`select app.close_deleting_account_transport(${literal(owner.id)}::uuid);`), '42501');
    sql(asOperator(`select app.clear_deleting_account_notification_capabilities(${literal(owner.id)}::uuid);`), '42501');
    process.stdout.write('Deletion transport operator denial verified through the isolated native login.\n');
    sql(`insert into app.church(id, public_id, slug, official_name, address_display, locality, country_code,
      timezone, status, created_by, location) values (${literal(churchId)}::uuid, ${literal(churchPublic)}::uuid,
      ${literal(`assistance-${churchId}`)}, 'Synthetic Assistance Church', 'Synthetic Public Address', 'Synthetic City', 'IT',
      'Europe/Rome', 'published', ${literal(owner.id)}::uuid,
      extensions.st_setsrid(extensions.st_makepoint(7.6,45.0),4326)::extensions.geography);
      insert into app.church_admin_membership(id, public_id, church_id, account_id, access_source) values
      (${literal(memberId)}::uuid, ${literal(memberPublic)}::uuid, ${literal(churchId)}::uuid, ${literal(owner.id)}::uuid, 'protected_repair');
      update app.account set status = 'restricted', updated_at = clock_timestamp() where id = ${literal(owner.id)}::uuid;
      update private.notification_preference set ride_email_enabled = false, web_push_enabled = false where account_id = ${literal(owner.id)}::uuid;`);
    const domain = () => sql(`select md5(jsonb_build_object(
      'church', (select to_jsonb(item) from app.church as item where id = ${literal(churchId)}::uuid),
      'members', (select jsonb_agg(to_jsonb(item) order by id) from app.church_admin_membership as item where church_id = ${literal(churchId)}::uuid),
      'identities', (select jsonb_agg(to_jsonb(item) order by id) from auth.users as item where id in (${subjects.map((id) => `${literal(id)}::uuid`).join(',')})),
      'accounts', (select jsonb_agg(to_jsonb(item) order by id) from app.account as item where id in (${subjects.map((id) => `${literal(id)}::uuid`).join(',')})),
      'contacts', (select jsonb_agg(to_jsonb(item) order by account_id) from private.account_contact as item where account_id in (${subjects.map((id) => `${literal(id)}::uuid`).join(',')})),
      'preferences', (select jsonb_agg(to_jsonb(item) order by account_id) from private.notification_preference as item where account_id in (${subjects.map((id) => `${literal(id)}::uuid`).join(',')}))
    )::text);`);
    const original = domain(); assert.equal(/^[0-9a-f]{32}$/.test(original), true);
    assert.deepEqual(await history(owner.actor), []); assert.deepEqual(await history(other.actor), []);
    for (const actor of [anonymous, admin]) for (const name of ['request_deletion_administration_assistance', 'current_deletion_administration_assistance']) {
      assert.equal(Boolean((await invoke(actor, name, name.startsWith('request_') ? { p_church_id: churchPublic } : {})).error), true);
    }
    assert.equal(Boolean((await invoke(other.actor, 'request_deletion_administration_assistance', { p_church_id: churchPublic })).error), true);
    assert.equal(Boolean((await invoke(owner.actor, 'request_deletion_administration_assistance',
      { p_church_id: churchPublic, p_account_id: other.id })).error), true);
    const additional = randomUUID();
    try {
      sql(`insert into app.church_admin_membership(id, church_id, account_id, access_source)
        values (${literal(additional)}::uuid, ${literal(churchId)}::uuid, ${literal(other.id)}::uuid, 'protected_repair');`);
      const refused = await invoke(owner.actor, 'request_deletion_administration_assistance', { p_church_id: churchPublic });
      assert.equal(refused.error?.code, 'PT409'); assert.equal(requestCount(), '0'); assert.equal(auditCount(), '0');
    } finally { sql(`delete from app.church_admin_membership where id = ${literal(additional)}::uuid;`); }
    const claimSql = (amr) => `begin; set local role authenticated; select set_config('request.jwt.claims',
      ${literal(JSON.stringify({ sub: owner.id, role: 'authenticated', amr }))}, true);
      select api.request_deletion_administration_assistance(${literal(churchPublic)}::uuid); commit;`;
    sql(claimSql([]), '42501');
    const age = Number(sql('select sensitive_reauth_max_age_seconds from ops.security_policy where singleton;'));
    const authenticatedAt = Number(sql('select floor(extract(epoch from clock_timestamp()))::bigint;')) - age + 3;
    const gateName = `assistance-reauth-${randomUUID()}`;
    const gate = asyncSql(`set application_name = ${literal(gateName)}; begin;
      select pg_advisory_xact_lock(hashtextextended('church-admin-slots:' || ${literal(churchId)},0)); select pg_sleep(4); commit;`);
    let waitingRequest;
    try {
      await waitForDatabaseCondition(`exists (select 1 from pg_stat_activity where application_name = ${literal(gateName)} and wait_event = 'PgSleep')`);
      waitingRequest = asyncSql(`set application_name = ${literal(`${gateName}-wait`)};
        ${claimSql([{ method: 'password', timestamp: authenticatedAt }])}`);
      await waitForDatabaseCondition(`exists (select 1 from pg_stat_activity where application_name = ${literal(`${gateName}-wait`)} and wait_event_type = 'Lock')`);
      assert.equal(sql(`select to_timestamp(${authenticatedAt}) + make_interval(secs => ${age}) > clock_timestamp();`), 't');
      const refused = await waitingRequest; assert.equal(refused.code !== 0, true); assert.equal(refused.state, '42501');
      assert.equal(requestCount(), '0'); assert.equal(auditCount(), '0');
    } finally { await Promise.all([gate, waitingRequest].filter(Boolean)); }
    try {
      sql(`begin; create function app.synthetic_deletion_assistance_failure() returns trigger language plpgsql as $$ begin
        if new.target_membership_id = ${literal(memberId)}::uuid then raise exception 'Synthetic private assistance failure'; end if; return new; end; $$;
        create trigger synthetic_deletion_assistance_failure after insert on ops.deletion_administration_assistance
          for each row execute function app.synthetic_deletion_assistance_failure(); commit;`);
      failureInstalled = true;
      assert.equal(Boolean((await invoke(owner.actor, 'request_deletion_administration_assistance', { p_church_id: churchPublic })).error), true);
      assert.equal(requestCount(), '0'); assert.equal(auditCount(), '0');
    } finally {
      if (failureInstalled) { sql('drop trigger synthetic_deletion_assistance_failure on ops.deletion_administration_assistance; drop function app.synthetic_deletion_assistance_failure();'); failureInstalled = false; }
    }
    const concurrent = await Promise.all([request(owner.actor), request(owner.actor)]);
    assert.deepEqual(concurrent[0], concurrent[1]); const receipt = concurrent[0];
    const keys = ['church_id','membership_id','request_id','requested_at','resolved_at','schema_version','status','support_reference'];
    assert.deepEqual(Object.keys(receipt).sort(), keys); assert.equal(receipt.schema_version, 1); assert.equal(receipt.status, 'requested');
    assert.equal(receipt.church_id === churchPublic && receipt.membership_id === memberPublic, true);
    assert.equal(/^ADM-[0-9A-F]{32}$/.test(receipt.support_reference), true);
    assert.equal(requestCount(), '1'); assert.equal(auditCount(), '1'); assert.equal(domain(), original);
    assert.equal(sql(`select count(*) from ops.church_administration_case where church_id = ${literal(churchId)}::uuid;`), '0');
    assert.equal(sql(`select count(*) from ops.deletion_request where subject_auth_id = ${literal(owner.id)}::uuid;`), '0');
    assert.deepEqual(await history(owner.actor), [receipt]); assert.deepEqual(await history(other.actor), []);
    const exported = await rpc(owner.actor, 'export_current_account_data');
    assert.deepEqual(exported.deletion_administration_assistance, [receipt]);
    assert.deepEqual((await rpc(other.actor, 'export_current_account_data')).deletion_administration_assistance, []);
    for (const privateValue of [owner.id, other.id, owner.email, other.email]) assert.equal(JSON.stringify(receipt).includes(privateValue), false);
    const standing = JSON.parse(sql(`select jsonb_build_object('status', status, 'updated_at', updated_at, 'deleted_at', deleted_at)
      from app.account where id = ${literal(owner.id)}::uuid;`));
    try {
      for (const state of ['deleting', 'deleted']) {
        sql(`update app.account set status = ${literal(state)}, updated_at = clock_timestamp(),
          deleted_at = case when ${literal(state)} = 'deleted' then clock_timestamp() else null end where id = ${literal(owner.id)}::uuid;`);
        assert.equal(Boolean((await invoke(owner.actor, 'current_deletion_administration_assistance')).error), true);
        assert.equal(Boolean((await invoke(owner.actor, 'request_deletion_administration_assistance', { p_church_id: churchPublic })).error), true);
      }
    } finally {
      sql(`update app.account set status = ${literal(standing.status)}, updated_at = ${literal(standing.updated_at)}::timestamptz,
        deleted_at = ${standing.deleted_at ? `${literal(standing.deleted_at)}::timestamptz` : 'null'} where id = ${literal(owner.id)}::uuid;`);
    }
    assert.equal(domain(), original);
    const incompleteIncoming = sql(`select public_id from app.account where id = ${literal(other.id)}::uuid;`);
    sql(asOperator(`select ops.prepare_deletion_assistance_replacement(${literal(receipt.request_id)}::uuid,
      ${literal(incompleteIncoming)}::uuid);`), '42501');
    assert.equal(sql(`select count(*) from ops.church_administration_case where church_id = ${literal(churchId)}::uuid;`), '0');
    const privateReference = 'SYNTHETIC-PRIVATE-REVIEW';
    const priorCase = JSON.parse(sql(asOperator(`select ops.prepare_church_administration_archival(
      ${literal(churchPublic)}::uuid, ${literal(memberPublic)}::uuid, ${literal(privateReference)});`)));
    const incoming = sql(`select public_id from app.account where id = ${literal(replacementAccountId)}::uuid;`);
    const replacementPreview = JSON.parse(sql(asOperator(`select ops.prepare_deletion_assistance_replacement(
      ${literal(receipt.request_id)}::uuid, ${literal(incoming)}::uuid);`)));
    assert.equal(replacementPreview.preview.administration_case_id === priorCase.preview.administration_case_id, true);
    assert.equal(replacementPreview.preview.replacement_account_id === incoming, true);
    assert.equal(replacementPreview.assistance_reference === receipt.support_reference, true);
    const prepared = JSON.parse(sql(asOperator(`select ops.prepare_deletion_assistance_archival(${literal(receipt.request_id)}::uuid);`)));
    assert.equal(prepared.preview.administration_case_id === priorCase.preview.administration_case_id, true);
    assert.equal(prepared.assistance_request_id === receipt.request_id, true);
    assert.equal(prepared.assistance_reference === receipt.support_reference, true);
    assert.equal(sql(`select count(*) from ops.church_administration_case where church_id = ${literal(churchId)}::uuid;`), '1');
    assert.equal(JSON.stringify(await history(owner.actor)).includes(privateReference), false);
    assert.equal((await history(owner.actor))[0].status, 'under_review'); assert.equal(domain(), original);
    const archived = execute(prepared); assert.equal(archived.status, 'archived');
    const resolved = (await history(owner.actor))[0]; assert.equal(resolved.status, 'resolved');
    assert.equal(resolved.request_id === receipt.request_id, true); assert.equal(Number.isFinite(Date.parse(resolved.resolved_at)), true);
    assert.deepEqual(await request(owner.actor), resolved); assert.equal(requestCount(), '1'); assert.equal(auditCount(), '1');
    assert.equal(sql(`select status from app.account where id = ${literal(owner.id)}::uuid;`), 'restricted');
    const activeAuth = await owner.actor.auth.getUser(); assert.equal(Boolean(activeAuth.error), false); assert.equal(activeAuth.data.user?.id === owner.id, true);
    const snapshot = () => sql(`select jsonb_agg(jsonb_build_object('oid', routine.oid, 'definition', md5(pg_get_functiondef(routine.oid)),
      'acl', routine.proacl::text, 'mode', routine.provolatile, 'definer', routine.prosecdef, 'config', routine.proconfig) order by routine.oid)
      from pg_proc as routine join pg_namespace as namespace on namespace.oid = routine.pronamespace
      where namespace.nspname in ('app','api','ops') and (routine.proname like '%deletion_administration_assistance%'
        or routine.proname in ('export_current_account_data','prepare_deletion_assistance_archival','prepare_deletion_assistance_replacement'));`);
    const expected = snapshot();
    sql(readFileSync(new URL('../supabase/migrations/20261201080000_deletion_administration_assistance.sql', import.meta.url), 'utf8'));
    assert.equal(snapshot(), expected); assert.deepEqual(await history(owner.actor), [resolved]);
    for (const role of ['anon','authenticated','service_role','orthodox_routes_church_operator']) {
      assert.equal(sql(`select has_table_privilege(${literal(role)}, 'ops.deletion_administration_assistance','SELECT,INSERT,UPDATE,DELETE');`), 'f');
      for (const signature of ['app.deletion_administration_assistance_receipt(uuid)','app.export_deletion_administration_assistance(uuid)',
        'ops.deletion_administration_assistance_target(uuid)']) {
        assert.equal(sql(`select has_function_privilege(${literal(role)},${literal(signature)},'EXECUTE');`), 'f');
      }
      for (const signature of ['api.request_deletion_administration_assistance(uuid)','api.current_deletion_administration_assistance()']) {
        assert.equal(sql(`select has_function_privilege(${literal(role)},${literal(signature)},'EXECUTE');`), role === 'authenticated' ? 't' : 'f');
      }
      for (const signature of ['ops.prepare_deletion_assistance_archival(uuid)','ops.prepare_deletion_assistance_replacement(uuid,uuid)']) {
        assert.equal(sql(`select has_function_privilege(${literal(role)},${literal(signature)},'EXECUTE');`), role === 'orthodox_routes_church_operator' ? 't' : 'f');
      }
    }
    assert.equal(sql(`select relrowsecurity and relforcerowsecurity from pg_class where oid = 'ops.deletion_administration_assistance'::regclass;`), 't');
    process.stdout.write('Deletion administration assistance verified: actual signed own/restricted intake, final-seat/refusal, post-slot-wait reauthentication, rollback/concurrency, safe own history/export, no consent or domain mutation, native reviewed archival/resolution, lifecycle denial and migration/ACL replay.\n');
  } finally {
    sql(`begin;
      delete from ops.deletion_administration_assistance where church_id = ${literal(churchId)}::uuid;
      delete from ops.audit_event where target_type = 'owner_operation' and target_id in (select id from ops.owner_operation where church_id = ${literal(churchId)}::uuid);
      delete from ops.church_administration_case where church_id = ${literal(churchId)}::uuid;
      delete from ops.owner_operation where church_id = ${literal(churchId)}::uuid;
      delete from ops.audit_event where target_id = ${literal(churchPublic)}::uuid;
      delete from app.church_admin_event where church_id = ${literal(churchId)}::uuid;
      delete from app.church_admin_membership where church_id = ${literal(churchId)}::uuid;
      delete from app.content_translation where content_source_id in (select id from app.content_source where object_type = 'church' and object_id = ${literal(churchId)}::uuid);
      delete from app.content_source where object_type = 'church' and object_id = ${literal(churchId)}::uuid;
      delete from app.church where id = ${literal(churchId)}::uuid; commit;`);
    for (const id of subjects) {
      sql(`delete from app.account where id = ${literal(id)}::uuid;`);
      const removed = await admin.auth.admin.deleteUser(id); assert.equal(Boolean(removed.error), false, 'Synthetic assistance Auth cleanup failed.');
    }
  }
}
