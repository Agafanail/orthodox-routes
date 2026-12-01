import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// Disposable local queue only: real signed actor/service RPCs, no provider send.
// App standing is a source-state fixture, not Auth revocation or account deletion.
export async function verifyDeletionNotificationBoundary({ admin, actor, accountId, container, rpc, sql, literal }) {
  assert.equal(container, 'supabase_db_orthodox-routes');
  const sourceId = randomUUID(); const operationKeys = []; let subscriptionId;
  const key = () => { const id = randomUUID(); operationKeys.push(id); return id; };
  const profile = JSON.parse(sql(`select jsonb_build_object('status', status, 'updated_at', updated_at, 'deleted_at', deleted_at)
    from app.account where id = ${literal(accountId)}::uuid;`));
  const preference = sql(`select to_jsonb(item) from private.notification_preference as item where account_id = ${literal(accountId)}::uuid;`);
  const fixture = `recipient_account_id = ${literal(accountId)}::uuid and object_public_id = ${literal(sourceId)}::uuid`;
  const remove = () => sql(`delete from app.notification where ${fixture};`);
  const create = () => sql(`select app.create_notification(${literal(accountId)}::uuid,
    'ride.response.received', 'account', ${literal(sourceId)}::uuid, '/trips', 'notifications.update', '{}'::jsonb, 99);`);
  const claim = () => rpc(admin, 'notification_worker_claim_job_v3', { p_lease_token: randomUUID(), p_channels: ['web_push'] });
  try {
    const subscription = await rpc(actor, 'upsert_push_subscription', { p_client_key: key(),
      p_endpoint: `https://push.example.test/deletion-${sourceId}`, p_device_label: 'Synthetic deletion boundary',
      p_p256dh_key: 'A'.repeat(43), p_auth_key: 'B'.repeat(22), p_vapid_key_version: 1 });
    subscriptionId = subscription.subscription_id;
    await rpc(actor, 'update_notification_preference', { p_client_key: key(), p_ride_email_enabled: true, p_web_push_enabled: true });
    sql(`update app.account set status = 'restricted', deleted_at = null where id = ${literal(accountId)}::uuid;`);
    create();
    const restricted = await claim(); assert.equal(restricted?.channel === 'web_push', true);
    remove();
    sql(`update app.account set status = ${literal(profile.status)}, deleted_at = null where id = ${literal(accountId)}::uuid;`);
    create();
    sql(`update app.account set status = 'deleting', deleted_at = null where id = ${literal(accountId)}::uuid;`);
    const identity = await actor.auth.getUser(); assert.equal(Boolean(identity.error), false); assert.equal(identity.data.user?.id === accountId, true);
    // Print only a Boolean on failure, never the transient push endpoint/keys.
    assert.equal((await claim()) === null, true, 'Deleting recipient retained a fresh push delivery handoff.');
    process.stdout.write('Deletion notification boundary verified: restricted delivery retained and deleting recipient denied fresh push handoff.\n');
  } finally {
    sql(`update app.account set status = ${literal(profile.status)}, updated_at = ${literal(profile.updated_at)}::timestamptz,
      deleted_at = ${profile.deleted_at ? `${literal(profile.deleted_at)}::timestamptz` : 'null'} where id = ${literal(accountId)}::uuid;`);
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
