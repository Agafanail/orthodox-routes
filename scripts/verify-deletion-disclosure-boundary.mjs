import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Reuse the actually signed pending-change participants in the disposable My Trips
// verifier. App standing is a source-state fixture, not Auth revocation/deletion.
export async function verifyDeletionDisclosureBoundary({ agreementId, passenger, driver, sql, literal }) {
  const participants = [passenger, driver];
  const invoke = async (actor, name, args = {}) => {
    const result = await actor.schema('api').rpc(name, args).abortSignal(AbortSignal.timeout(12_000));
    assert.equal(Boolean(result.error), false, `Counterparty disclosure read failed: ${name}.`);
    return result.data;
  };
  const original = new Map(participants.map((subject) => [subject.id, JSON.parse(sql(`select jsonb_build_object(
    'status', status, 'updated_at', updated_at, 'deleted_at', deleted_at) from app.account where id = ${literal(subject.id)}::uuid;`))]));
  const restore = (subject) => {
    const state = original.get(subject.id);
    sql(`update app.account set status = ${literal(state.status)}, updated_at = ${literal(state.updated_at)}::timestamptz,
      deleted_at = ${state.deleted_at ? `${literal(state.deleted_at)}::timestamptz` : 'null'} where id = ${literal(subject.id)}::uuid;`);
  };
  const target = `(select id from app.ride_agreement where public_id = ${literal(agreementId)}::uuid)`;
  const fingerprint = () => sql(`select md5(jsonb_build_object(
    'agreement', (select to_jsonb(item) from app.ride_agreement as item where id = ${target}),
    'proposals', (select jsonb_agg(to_jsonb(item) order by id) from app.agreement_change_proposal as item where agreement_id = ${target}),
    'snapshots', (select jsonb_agg(to_jsonb(item) order by id) from app.ride_condition_snapshot as item
      where id in (select active_snapshot_id from app.ride_agreement where id = ${target}
        union select proposed_snapshot_id from app.agreement_change_proposal where agreement_id = ${target})),
    'contacts', (select jsonb_agg(to_jsonb(item) order by participant_account_id) from private.agreement_contact_snapshot as item where agreement_id = ${target}),
    'accounts', (select jsonb_agg(to_jsonb(item) order by id) from app.account as item
      where id in (${participants.map((subject) => `${literal(subject.id)}::uuid`).join(',')}))
  )::text);`);
  const before = fingerprint(); assert.equal(/^[0-9a-f]{32}$/.test(before), true);
  const args = { p_agreement_id: agreementId };
  try {
    for (const [index, subject] of participants.entries()) {
      const peer = participants[1 - index];
      sql(`update app.account set status = 'restricted', updated_at = clock_timestamp(), deleted_at = null where id = ${literal(subject.id)}::uuid;`);
      assert.equal(Boolean(await invoke(peer.client, 'get_agreement_contacts', args)), true);
      assert.equal(Boolean(await invoke(peer.client, 'get_agreement_exact_place', args)), true);
      const restricted = await invoke(peer.client, 'get_my_trip_details', args);
      assert.equal(Boolean(restricted.contacts && restricted.places && restricted.change?.places), true);
      assert.equal((await invoke(peer.client, 'current_ride_agreements')).find((item) => item.agreement_id === agreementId)?.contact_available, true);
      for (const state of ['deleting', 'deleted']) {
        sql(`update app.account set status = ${literal(state)}, updated_at = clock_timestamp(),
          deleted_at = case when ${literal(state)} = 'deleted' then clock_timestamp() else null end where id = ${literal(subject.id)}::uuid;`);
        const identity = await subject.client.auth.getUser(); assert.equal(Boolean(identity.error), false);
        assert.equal(identity.data.user?.id === subject.id, true);
        assert.equal((await invoke(peer.client, 'current_eligibility')).eligible, true);
        // On failure print booleans only, never contacts, exact/proposed places or response bodies.
        assert.equal((await invoke(peer.client, 'get_agreement_contacts', args)) === null, true,
          `Counterparty retained contact disclosure while the subject is ${state}.`);
        assert.equal((await invoke(peer.client, 'get_agreement_exact_place', args)) === null, true,
          `Counterparty retained exact-place disclosure while the subject is ${state}.`);
        const detail = await invoke(peer.client, 'get_my_trip_details', args);
        assert.equal(Boolean(detail), true); assert.equal(detail.status, 'change_pending');
        assert.equal(detail.contacts === null && detail.places === null && detail.change === null && detail.conditions === null, true,
          'Accepted or proposed private details survived participant deletion standing.');
        assert.equal(JSON.stringify(detail).includes('"exact_address"') || JSON.stringify(detail).includes('"exact_point"'), false);
        assert.equal((await invoke(peer.client, 'current_ride_agreements')).find((item) => item.agreement_id === agreementId)?.contact_available, false);
      }
      restore(subject);
      assert.equal(Boolean(await invoke(peer.client, 'get_agreement_contacts', args)), true);
      assert.equal(Boolean((await invoke(peer.client, 'get_my_trip_details', args)).change?.places), true);
    }
  } finally {
    for (const subject of participants) restore(subject);
    assert.equal(fingerprint(), before, 'Disclosure checks mutated agreement/snapshots/contacts/standing.');
  }
  const definitions = () => sql(`select jsonb_agg(jsonb_build_object('oid', oid, 'definition', md5(pg_get_functiondef(oid)),
    'acl', proacl::text, 'mode', provolatile, 'definer', prosecdef, 'config', proconfig) order by oid)
    from pg_proc where oid in ('app.agreement_disclosure_participants_available(uuid)'::regprocedure,
      'api.get_agreement_contacts(uuid)'::regprocedure, 'api.get_agreement_exact_place(uuid)'::regprocedure,
      'api.current_ride_agreements()'::regprocedure, 'api.get_my_trip_details(uuid)'::regprocedure);`);
  const expected = definitions();
  sql(readFileSync(new URL('../supabase/migrations/20261201090000_deletion_disclosure_boundary.sql', import.meta.url), 'utf8'));
  assert.equal(definitions(), expected);
  for (const role of ['anon', 'authenticated', 'service_role', 'orthodox_routes_church_operator']) {
    assert.equal(sql(`select has_function_privilege(${literal(role)}, 'app.agreement_disclosure_participants_available(uuid)', 'EXECUTE');`), 'f');
  }
  assert.equal(sql(`select count(*) from pg_proc where oid = 'app.agreement_disclosure_participants_available(uuid)'::regprocedure
    and provolatile = 's' and not prosecdef and proconfig @> array['search_path=""'];`), '1');
  process.stdout.write('Deletion disclosure boundary verified: active counterparty denied contact/exact/proposed details for either deleting/deleted participant, restricted disclosure retained, source standing restored, immutable history preserved and migration/mode/ACL replay.\n');
}
