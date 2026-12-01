import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import { setTimeout as delay } from 'node:timers/promises';

// Dedicated disposable identities only. Source standing and accepted/delivered
// facts are synthetic; no provider sends or actual deletion workflow is invoked.
export async function verifyDeletionNotificationCleanup({ admin, url, publicKey, container, sql, literal }) {
  const origin = new URL(url);
  assert.equal(container === 'supabase_db_orthodox-routes' && origin.protocol === 'http:'
    && ['127.0.0.1', 'localhost'].includes(origin.hostname) && origin.pathname === '/'
    && !origin.username && !origin.password && !origin.search && !origin.hash, true);
  const subjects = []; const processes = []; const pendingMutations = [];
  const password = `Synthetic-notification-cleanup-${randomUUID()}-Aa1!`;
  const rpc = async (client, name, args = {}) => {
    const result = await client.schema('api').rpc(name, args).abortSignal(AbortSignal.timeout(12_000));
    assert.equal(Boolean(result.error), false, `Notification cleanup fixture RPC failed: ${name}.`); return result.data;
  };
  const makeUser = async () => {
    const email = `notification-cleanup-${randomUUID()}@example.test`;
    const created = await admin.auth.admin.createUser({ email, password, email_confirm: true });
    assert.equal(Boolean(created.error), false); assert.equal(typeof created.data.user?.id, 'string');
    const subject = { id: created.data.user.id }; subjects.push(subject);
    subject.actor = createClient(url, publicKey, { auth: { autoRefreshToken: false, detectSessionInUrl: false, persistSession: false } });
    const signed = await subject.actor.auth.signInWithPassword({ email, password });
    assert.equal(Boolean(signed.error), false);
    await rpc(subject.actor, 'create_account', { p_display_name: 'Synthetic Notification Cleanup', p_preferred_language: 'en', p_phone_e164: null });
    return subject;
  };
  const addSubscription = (subject, suffix) => rpc(subject.actor, 'upsert_push_subscription', { p_client_key: randomUUID(),
    p_endpoint: `https://push.example.test/cleanup-${suffix}`, p_device_label: 'Synthetic cleanup device',
    p_p256dh_key: 'A'.repeat(43), p_auth_key: 'B'.repeat(22), p_vapid_key_version: 1 });
  const create = (subject, priority = 99) => sql(`select app.create_notification(${literal(subject.id)}::uuid,
    'ride.response.received', 'account', ${literal(randomUUID())}::uuid, '/trips', 'notifications.update', '{}'::jsonb, ${priority});`);
  const launch = (statement) => {
    const child = spawn('docker', ['exec', '-i', container, 'psql', '-U', 'postgres', '-d', 'postgres',
      '-v', 'ON_ERROR_STOP=1', '-At', '-f', '-'], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true, timeout: 15_000 });
    child.stdin.on('error', () => {});
    const done = new Promise((resolve) => { child.once('error', () => resolve(-1)); child.once('close', resolve); });
    child.stdin.write(`${statement}\n`); const process = { child, done }; processes.push(process); return process;
  };
  const finish = (process) => {
    if (!process.child.stdin.writableEnded && !process.child.stdin.destroyed) process.child.stdin.end('rollback;\n');
  };
  const expectedFailure = (call, code) => `do $$ begin begin perform ${call}; exception when sqlstate '${code}' then return; end;
    raise exception 'Notification cleanup accepted an invalid invocation.'; end $$;`;
  const json = (statement) => JSON.parse(sql(statement).split(/\r?\n/).findLast((line) => line.startsWith('{')));
  try {
    const owner = await makeUser(); const other = await makeUser();
    const target = `${literal(owner.id)}::uuid`, witness = `${literal(other.id)}::uuid`;
    const invoke = `app.clear_deleting_account_notification_capabilities(${target})`;
    const ownSubscriptionIds = [];
    for (let index = 0; index < 3; index += 1) ownSubscriptionIds.push((await addSubscription(owner, `${randomUUID()}-${index}`)).subscription_id);
    await addSubscription(other, randomUUID());
    for (const subject of [owner, other]) await rpc(subject.actor, 'update_notification_preference', {
      p_client_key: randomUUID(), p_ride_email_enabled: true, p_web_push_enabled: true });
    const ownNotices = [create(owner), create(owner), create(owner)]; const otherNotice = create(other, 5);
    const lease = randomUUID();
    const leased = await rpc(admin, 'notification_worker_claim_job_v3', { p_lease_token: lease, p_channels: ['email'] });
    assert.equal(Boolean(leased) && ownNotices.includes(leased.notification_id), true);
    sql(`update private.push_subscription set state = 'revoked', revoked_at = clock_timestamp()
      where public_id = ${literal(ownSubscriptionIds[1])}::uuid and account_id = ${target};
      update private.push_subscription set state = 'invalid' where public_id = ${literal(ownSubscriptionIds[2])}::uuid and account_id = ${target};
      update app.notification_delivery as delivery set state = 'delivered', sent_at = clock_timestamp(), delivered_at = clock_timestamp(),
        provider_adapter = 'synthetic-push', provider_reference = ${literal(randomUUID())}
      from app.notification as notification where notification.id = delivery.notification_id
        and notification.public_id = ${literal(ownNotices[2])}::uuid and delivery.channel = 'web_push';
      update app.outbox_job as job set state = 'sent', completed_at = clock_timestamp(), lock_owner = null, lock_deadline = null
      from app.notification_delivery as delivery join app.notification as notification on notification.id = delivery.notification_id
      where job.payload_reference = delivery.id and notification.public_id = ${literal(ownNotices[2])}::uuid and delivery.channel = 'web_push';`);
    const own = `notification.recipient_account_id = ${target}`;
    const graph = (id) => sql(`select md5(jsonb_build_object(
      'notices', (select jsonb_agg(to_jsonb(item) order by id) from app.notification as item where recipient_account_id = ${id}),
      'deliveries', (select jsonb_agg(to_jsonb(delivery) order by delivery.id) from app.notification_delivery as delivery
        join app.notification as notification on notification.id = delivery.notification_id where notification.recipient_account_id = ${id}),
      'jobs', (select jsonb_agg(to_jsonb(job) order by job.id) from app.outbox_job as job join app.notification_delivery as delivery on delivery.id = job.payload_reference
        join app.notification as notification on notification.id = delivery.notification_id where notification.recipient_account_id = ${id}),
      'destinations', (select jsonb_agg(to_jsonb(destination) order by destination.delivery_id) from private.notification_destination as destination
        join app.notification_delivery as delivery on delivery.id = destination.delivery_id join app.notification as notification on notification.id = delivery.notification_id
        where notification.recipient_account_id = ${id}),
      'subscriptions', (select jsonb_agg(to_jsonb(item) order by id) from private.push_subscription as item where account_id = ${id}),
      'preference', (select to_jsonb(item) from private.notification_preference as item where account_id = ${id}),
      'operations', (select jsonb_agg(to_jsonb(item) order by operation_type, client_key) from private.notification_operation as item where actor_account_id = ${id}))::text);`);
    const preserved = () => sql(`select md5(jsonb_build_object(
      'notices', (select jsonb_agg(to_jsonb(item) order by id) from app.notification as item where recipient_account_id = ${target}),
      'accepted', (select jsonb_agg(to_jsonb(delivery) - 'subscription_id' order by delivery.id) from app.notification_delivery as delivery
        join app.notification as notification on notification.id = delivery.notification_id
        where ${own} and notification.public_id = ${literal(ownNotices[2])}::uuid and delivery.channel = 'web_push'),
      'accepted_jobs', (select jsonb_agg(to_jsonb(job) order by job.id) from app.outbox_job as job join app.notification_delivery as delivery on delivery.id = job.payload_reference
        join app.notification as notification on notification.id = delivery.notification_id
        where ${own} and notification.public_id = ${literal(ownNotices[2])}::uuid and delivery.channel = 'web_push'))::text);`);
    const before = graph(target); const otherBefore = graph(witness); const historyBefore = preserved();
    for (const state of ['active', 'email_verified', 'restricted', 'deleted']) {
      sql(`begin; update app.account set status = ${literal(state)}, deleted_at = ${state === 'deleted' ? 'clock_timestamp()' : 'null'} where id = ${target};
        ${expectedFailure(invoke, 'P0002')} rollback;`);
    }
    sql(`${expectedFailure('app.clear_deleting_account_notification_capabilities(null)', '22023')}
      ${expectedFailure(`app.clear_deleting_account_notification_capabilities(${literal(randomUUID())}::uuid)`, 'P0002')}`);
    for (const role of ['anon', 'authenticated', 'service_role', 'orthodox_routes_church_operator']) {
      assert.equal(sql(`select has_function_privilege(${literal(role)}, 'app.clear_deleting_account_notification_capabilities(uuid)', 'EXECUTE');`), 'f');
      if (role !== 'orthodox_routes_church_operator') sql(`begin; set local role ${role}; ${expectedFailure(invoke, '42501')} rollback;`);
    }
    assert.equal(graph(target), before); assert.equal(graph(witness), otherBefore);
    sql(`update app.account set status = 'deleting', deleted_at = null where id = ${target};`);
    const identitySource = () => sql(`select md5(jsonb_build_object(
      'accounts', (select jsonb_agg(to_jsonb(item) order by id) from app.account as item where id in (${target}, ${witness})),
      'identities', (select jsonb_agg(to_jsonb(item) order by id) from auth.users as item where id in (${target}, ${witness})),
      'contacts', (select jsonb_agg(to_jsonb(item) order by account_id) from private.account_contact as item
        where account_id in (${target}, ${witness})))::text);`);
    const identityBefore = identitySource();

    const gateName = `notification-cleanup-${randomUUID()}`;
    const gate = launch(`begin; set application_name = ${literal(gateName)};
      select job.id from app.outbox_job as job join app.notification_delivery as delivery on delivery.id = job.payload_reference
        join app.notification as notification on notification.id = delivery.notification_id where ${own} order by job.id limit 1 for update of job;`);
    try {
      const deadline = performance.now() + 5000;
      while (sql(`select exists(select 1 from pg_stat_activity where application_name = ${literal(gateName)} and state = 'idle in transaction');`) !== 't') {
        assert.equal(performance.now() < deadline, true, 'Cleanup source holder did not acquire the exact job.'); await delay(40);
      }
      sql(expectedFailure(invoke, '55P03'));
    } finally { finish(gate); assert.equal(await gate.done, 0); }
    assert.equal(graph(target), before); assert.equal(graph(witness), otherBefore);
    // Fail at the last private-table deletion after all other writes/erasure.
    sql(`begin; create function pg_temp.refuse_cleanup_preference() returns trigger language plpgsql as $fixture$
      begin raise exception using errcode = 'P0098', message = 'Synthetic late cleanup failure.'; end $fixture$;
      create trigger fixture_notification_cleanup_failure before delete on private.notification_preference for each row
        when (old.account_id = ${target}) execute function pg_temp.refuse_cleanup_preference();
      ${expectedFailure(invoke, 'P0098')} rollback;`);
    assert.equal(graph(target), before); assert.equal(graph(witness), otherBefore);
    // A corrupt cross-recipient FK must not cause another recipient's SET NULL.
    sql(`begin; update app.notification_delivery as delivery set subscription_id =
      (select id from private.push_subscription where public_id = ${literal(ownSubscriptionIds[0])}::uuid)
      from app.notification as notification where notification.id = delivery.notification_id
        and notification.public_id = ${literal(otherNotice)}::uuid and delivery.channel = 'web_push';
      ${expectedFailure(invoke, '55000')} rollback;`);
    assert.equal(graph(target), before); assert.equal(graph(witness), otherBefore);

    // Both actual signed RPCs begin while active and wait before the new SHARE
    // fence. A completed cleanup must win before either request can recreate data.
    sql(`update app.account set status = 'active' where id = ${target};`);
    const mutationGateName = `notification-mutations-${randomUUID()}`;
    const mutationKeys = [randomUUID(), randomUUID()];
    const mutationGate = launch(`begin; set application_name = ${literal(mutationGateName)};
      select pg_advisory_xact_lock(hashtextextended(${literal(`${owner.id}:upsert_push_subscription:${mutationKeys[0]}`)}, 0));
      select pg_advisory_xact_lock(hashtextextended(${literal(`${owner.id}:update_notification_preference:${mutationKeys[1]}`)}, 0));`);
    const waitFor = async (condition) => {
      const deadline = performance.now() + 5000;
      while (sql(`select (${condition});`) !== 't') {
        assert.equal(performance.now() < deadline, true, 'Notification mutation lifecycle barrier was not observed.'); await delay(40);
      }
    };
    let result;
    try {
      await waitFor(`exists(select 1 from pg_stat_activity where application_name = ${literal(mutationGateName)} and state = 'idle in transaction')`);
      for (const [name, args] of [
        ['upsert_push_subscription', { p_client_key: mutationKeys[0], p_endpoint: `https://push.example.test/waiting-${randomUUID()}`,
          p_device_label: 'Synthetic waiting subscription', p_p256dh_key: 'A'.repeat(43), p_auth_key: 'B'.repeat(22), p_vapid_key_version: 1 }],
        ['update_notification_preference', { p_client_key: mutationKeys[1], p_ride_email_enabled: true, p_web_push_enabled: true }],
      ]) pendingMutations.push(owner.actor.schema('api').rpc(name, args).abortSignal(AbortSignal.timeout(12_000))
        .then((response) => response.error?.code === '42501'));
      await waitFor(`(select count(*) from pg_stat_activity as waiter join pg_stat_activity as holder
        on holder.pid = any(pg_blocking_pids(waiter.pid)) where holder.application_name = ${literal(mutationGateName)}
          and (waiter.query like '%upsert_push_subscription%' or waiter.query like '%update_notification_preference%')) = 2`);
      sql(`update app.account set status = 'deleting', deleted_at = null where id = ${target};`);
      result = json(`select ${invoke};`);
    } finally { finish(mutationGate); assert.equal(await mutationGate.done, 0); }
    for (const pending of pendingMutations) assert.equal(await pending, true, 'A pre-deletion capability RPC recreated data after cleanup.');
    assert.equal(result.schema_version === 1 && result.subscriptions === 3 && result.preferences === 1
      && result.destinations > 0 && result.operations > 0 && result.jobs > 0 && result.deliveries > 0, true);
    assert.equal(graph(witness), otherBefore, 'Cleanup changed another account notification graph.');
    assert.equal(identitySource(), identityBefore, 'Notification cleanup changed identity/account/contact source.');
    assert.equal(preserved(), historyBefore, 'Cleanup changed notification/known delivery history beyond the retired subscription FK.');
    for (const [table, column] of [['push_subscription', 'account_id'], ['notification_preference', 'account_id'], ['notification_operation', 'actor_account_id']]) {
      assert.equal(sql(`select count(*) from private.${table} where ${column} = ${target};`), '0');
    }
    assert.equal(sql(`select count(*) from private.notification_destination as destination join app.notification_delivery as delivery on delivery.id = destination.delivery_id
      join app.notification as notification on notification.id = delivery.notification_id where ${own};`), '0');
    assert.equal(sql(`select count(*) from app.outbox_job as job join app.notification_delivery as delivery on delivery.id = job.payload_reference
      join app.notification as notification on notification.id = delivery.notification_id where ${own} and job.state in ('queued','retry','claimed');`), '0');
    const after = graph(target);
    assert.deepEqual(json(`select ${invoke};`), { schema_version: 1, jobs: 0, deliveries: 0, destinations: 0, subscriptions: 0, operations: 0, preferences: 0 });
    assert.equal(graph(target), after);
    const late = await rpc(admin, 'notification_worker_complete_job', { p_job_id: leased.job_id, p_lease_token: lease,
      p_outcome: 'sent', p_provider_adapter: 'resend-email-v1', p_provider_reference: randomUUID() });
    assert.equal(late, false); assert.equal(graph(target), after, 'A retired lease changed deletion history.');
    assert.equal(sql(`select app.create_notification(${target}, 'ride.response.received', 'account', ${literal(randomUUID())}::uuid,
      '/trips', 'notifications.update', '{}'::jsonb, 99) is null;`), 't');
    assert.equal(graph(target), after, 'A late producer recreated destination material after preferences were erased.');
    const refused = await owner.actor.schema('api').rpc('upsert_push_subscription', { p_client_key: randomUUID(),
      p_endpoint: `https://push.example.test/late-${randomUUID()}`, p_device_label: 'Synthetic late re-enrollment',
      p_p256dh_key: 'A'.repeat(43), p_auth_key: 'B'.repeat(22), p_vapid_key_version: 1 });
    assert.equal(Boolean(refused.error), true); assert.equal(graph(target), after);
    const stillSigned = await owner.actor.auth.getUser();
    assert.equal(Boolean(stillSigned.error), false); assert.equal(stillSigned.data.user?.id === owner.id, true);
    const unaffected = await rpc(admin, 'notification_worker_claim_job_v3', { p_lease_token: randomUUID(), p_channels: ['email'] });
    assert.equal(unaffected?.notification_id === otherNotice, true, 'Cleanup disabled the unrelated recipient.');

    const definition = () => sql(`select jsonb_build_object('oid', oid, 'body', md5(pg_get_functiondef(oid)), 'acl', proacl::text,
      'mode', provolatile, 'definer', prosecdef, 'config', proconfig) from pg_proc
      where oid = 'app.clear_deleting_account_notification_capabilities(uuid)'::regprocedure;`);
    const mutations = () => sql(`select jsonb_agg(jsonb_build_object('oid', oid, 'body', md5(pg_get_functiondef(oid)),
      'acl', proacl::text, 'mode', provolatile, 'definer', prosecdef, 'config', proconfig) order by oid)
      from pg_proc where oid in ('api.upsert_push_subscription(text,text,text,integer,text,uuid)'::regprocedure,
        'api.update_notification_preference(boolean,boolean,uuid,uuid)'::regprocedure);`);
    const expectedMutations = mutations();
    const expected = definition();
    sql(readFileSync(new URL('../supabase/migrations/20261201130000_deletion_notification_cleanup.sql', import.meta.url), 'utf8'));
    assert.equal(definition(), expected); assert.equal(mutations(), expectedMutations);
    assert.equal(sql(`select count(*) from pg_proc where oid = 'app.clear_deleting_account_notification_capabilities(uuid)'::regprocedure
      and provolatile = 'v' and not prosecdef and proconfig @> array['search_path=""'];`), '1');
    assert.equal(sql(`select count(*) from pg_index where indexrelid = 'private.push_subscription_account_cleanup'::regclass and indisvalid and indisready;`), '1');
    process.stdout.write('Deletion notification cleanup verified: ungranted deleting-only erasure, all subscription states/destination copies/preferences/operations, retired leases, preserved known history, unrelated delivery, busy refusal, late full rollback, cross-owner refusal, already-running subscription/preference refusal, exact-once retry and migration/index/ACL replay.\n');
  } finally {
    for (const process of processes) finish(process); await Promise.all(processes.map((process) => process.done));
    await Promise.allSettled(pendingMutations);
    for (const subject of subjects) {
      sql(`delete from app.account where id = ${literal(subject.id)}::uuid;`);
      const removed = await admin.auth.admin.deleteUser(subject.id); assert.equal(Boolean(removed.error), false);
      sql(`delete from auth.audit_log_entries where payload->>'user_id' = ${literal(subject.id)} or payload->>'actor_id' = ${literal(subject.id)};`);
    }
  }
}
