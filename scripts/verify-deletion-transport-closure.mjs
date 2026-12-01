import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

// Disposable My Trips stack only. Root invokes the unexposed phase with synthetic
// App standing; actual signed peers verify the resulting domain/read boundaries.
// This does not confirm deletion or exercise Auth revocation/physical erasure.
export async function verifyDeletionTransportClosure({ clients, identities, church, rpc, arrangeRide,
  publishRequest, publishOccurrence, requestPlaceId, isoAfter, sql, sqlAsync, literal }) {
  const subject = (index) => `${literal(identities[index].id)}::uuid`;
  const internal = (table, id) => `(select id from app.${table} where public_id = ${literal(id)}::uuid)`;
  const invoke = (index) => `app.close_deleting_account_transport(${subject(index)})`;
  const deleting = (index) => `update app.account set status = 'deleting', deleted_at = null where id = ${subject(index)};`;
  const json = (statement) => JSON.parse(sql(statement).split(/\r?\n/).findLast((line) => line.startsWith('{')));
  const full = await arrangeRide(2, church, isoAfter(49, 10), 'DELETION_FULL');
  const passengerRide = await arrangeRide(0, church, isoAfter(50, 11), 'DELETION_PASSENGER');
  const proposal = await rpc(clients[0], 'propose_agreement_change', {
    p_agreement_id: passengerRide.agreement.agreement_id,
    p_changes: { passenger_return_required: true }, p_client_key: randomUUID(),
  });
  const partialRequest = await publishRequest(1, church, isoAfter(51, 12), 'DELETION_PARTIAL', 3);
  const partialOffer = await publishOccurrence(church, isoAfter(51, 12), 'DELETION_PARTIAL', 4);
  const partialResponse = await rpc(clients[3], 'submit_driver_response', {
    p_client_key: randomUUID(), p_occurrence_id: partialOffer.occurrence_id,
    p_request_id: partialRequest.request_id, p_place_id: await requestPlaceId(church, partialRequest.request_id),
    p_offered_passenger_count: 1,
  });
  const partialAgreement = await rpc(clients[1], 'confirm_ride_response', {
    p_client_key: randomUUID(), p_response_id: partialResponse.response_id,
  });
  const pendingRequest = await publishRequest(0, church, isoAfter(52, 13), 'DELETION_PENDING');
  const pendingOffer = await publishOccurrence(church, isoAfter(52, 13), 'DELETION_PENDING');
  const pending = await rpc(clients[3], 'submit_driver_response', {
    p_client_key: randomUUID(), p_occurrence_id: pendingOffer.occurrence_id,
    p_request_id: pendingRequest.request_id, p_place_id: await requestPlaceId(church, pendingRequest.request_id),
    p_offered_passenger_count: 1,
  });
  const awaitingRequest = await publishRequest(1, church, isoAfter(53, 14), 'DELETION_AWAIT_DRIVER');
  const awaitingOffer = await publishOccurrence(church, isoAfter(53, 14), 'DELETION_AWAIT_DRIVER');
  const awaiting = await rpc(clients[1], 'submit_passenger_response', {
    p_client_key: randomUUID(), p_occurrence_id: awaitingOffer.occurrence_id, p_request_id: awaitingRequest.request_id,
  });
  for (const [offset, state] of [[46, 'draft'], [47, 'verification'], [48, 'restore']]) {
    const request = await publishRequest(0, church, isoAfter(offset, 15), `DELETION_${state.toUpperCase()}`);
    sql(`update app.passenger_request set status = ${literal(state)} where public_id = ${literal(request.request_id)}::uuid;`);
  }
  const racingRequest = await publishRequest(2, church, isoAfter(54, 16), 'DELETION_RACING_CONFIRM');
  const racingOffer = await publishOccurrence(church, isoAfter(54, 16), 'DELETION_RACING_CONFIRM');
  const racingResponse = await rpc(clients[3], 'submit_driver_response', {
    p_client_key: randomUUID(), p_occurrence_id: racingOffer.occurrence_id,
    p_request_id: racingRequest.request_id, p_place_id: await requestPlaceId(church, racingRequest.request_id),
    p_offered_passenger_count: 1,
  });
  const accounts = identities.map((value) => `${literal(value.id)}::uuid`).join(',');
  const profile = sql(`select jsonb_agg(to_jsonb(item) order by id) from app.account as item where id in (${accounts});`);
  const historyIds = sql(`select coalesce(jsonb_agg(id order by id), '[]'::jsonb) from app.ride_agreement
    where status not in ('confirmed', 'change_pending');`);
  const preserved = () => sql(`select md5(jsonb_build_object(
    'snapshots', (select jsonb_agg(to_jsonb(item) order by id) from app.ride_condition_snapshot as item),
    'contacts', (select jsonb_agg(to_jsonb(item) order by agreement_id, participant_account_id) from private.agreement_contact_snapshot as item),
    'places', (select jsonb_agg(to_jsonb(item) order by id) from private.user_place as item),
    'history', (select jsonb_agg(to_jsonb(item) order by id) from app.ride_agreement as item
      where id in (select value::uuid from jsonb_array_elements_text(${literal(historyIds)}::jsonb))),
    'unrelated', (select to_jsonb(item) from app.account as item where id = ${subject(4)})
  )::text);`);
  // Full-state fingerprint for refusal/late-failure/replay checks; never print rows.
  const fingerprint = () => sql(`select md5(jsonb_build_object(
    'accounts', (select jsonb_agg(to_jsonb(item) order by id) from app.account as item),
    'requests', (select jsonb_agg(to_jsonb(item) order by id) from app.passenger_request as item),
    'occurrences', (select jsonb_agg(to_jsonb(item) order by id) from app.driver_offer_occurrence as item),
    'series', (select jsonb_agg(to_jsonb(item) order by id) from app.driver_offer_series as item),
    'responses', (select jsonb_agg(to_jsonb(item) order by id) from app.ride_response as item),
    'agreements', (select jsonb_agg(to_jsonb(item) order by id) from app.ride_agreement as item),
    'changes', (select jsonb_agg(to_jsonb(item) order by id) from app.agreement_change_proposal as item),
    'events', (select jsonb_agg(to_jsonb(item) order by id) from app.agreement_event as item),
    'audit', (select jsonb_agg(to_jsonb(item) order by id) from ops.audit_event as item),
    'notifications', (select jsonb_agg(to_jsonb(item) order by id) from app.notification as item),
    'deliveries', (select jsonb_agg(to_jsonb(item) order by id) from app.notification_delivery as item)
  )::text);`);
  const expectSqlFailure = (expression, state) => `do $$ begin begin perform ${expression};
    exception when sqlstate '${state}' then return; end;
    raise exception 'Deletion phase accepted an invalid invocation.'; end $$;`;
  const before = fingerprint();
  for (const state of ['active', 'restricted', 'email_verified', 'deleted']) {
    sql(`begin; update app.account set status = ${literal(state)}, deleted_at =
      ${state === 'deleted' ? 'clock_timestamp()' : 'null'} where id = ${subject(0)};
      ${expectSqlFailure(invoke(0), 'P0002')} rollback;`);
  }
  sql(`${expectSqlFailure('app.close_deleting_account_transport(null)', '22023')}
    ${expectSqlFailure(`app.close_deleting_account_transport(${literal(randomUUID())}::uuid)`, 'P0002')}`);
  for (const role of ['anon', 'authenticated', 'service_role', 'orthodox_routes_church_operator']) {
    assert.equal(sql(`select has_function_privilege(${literal(role)}, 'app.close_deleting_account_transport(uuid)', 'EXECUTE');`), 'f');
    // The local postgres role cannot SET the deliberately isolated operator role.
    // Its actual login denial is covered by the native owner verifier instead.
    if (role !== 'orthodox_routes_church_operator') sql(`begin; set local role ${role}; ${expectSqlFailure(invoke(0), '42501')} rollback;`);
  }
  assert.equal(fingerprint(), before);

  // A failure at the final series write must roll back cancellation, capacity,
  // response transitions, notification creation and audit together.
  sql(`begin; ${deleting(3)}
    create function pg_temp.refuse_deletion_series() returns trigger language plpgsql as $fixture$
    begin raise exception using errcode = 'P0099', message = 'Synthetic late deletion failure.'; end $fixture$;
    create trigger fixture_deletion_failure before update on app.driver_offer_series
      for each row execute function pg_temp.refuse_deletion_series();
    ${expectSqlFailure(invoke(3), 'P0099')} rollback;`);
  assert.equal(fingerprint(), before, 'Late deletion failure left partial domain or notification writes.');

  // Causal concurrent holder, not an arbitrary sleep before calling the phase.
  const marker = `deletion-closure-${randomUUID()}`;
  const holder = sqlAsync(`begin; set application_name = ${literal(marker)};
    select id from app.passenger_request where id = ${internal('passenger_request', passengerRide.request.request_id)} for update;
    select pg_sleep(4); rollback;`);
  try {
    let ready = false;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      ready = sql(`select exists(select 1 from pg_stat_activity where application_name = ${literal(marker)} and wait_event = 'PgSleep');`) === 't';
      if (ready) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(ready, true, 'Concurrent deletion fixture did not acquire the exact source.');
    sql(`begin; ${deleting(0)} ${expectSqlFailure(invoke(0), '55P03')} rollback;`);
  } finally { await holder; }
  assert.equal(fingerprint(), before, 'Busy deletion phase left partial state.');

  // The committed synthetic phase is intentionally last in this disposable
  // verifier. Restore account standing only; closed fixture trips stay closed.
  const immutable = preserved();
  try {
    const first = json(`begin; ${deleting(0)} select ${invoke(0)}; commit;`);
    assert.equal(first.schema_version, 1); assert.equal(first.agreements > 0 && first.responses > 0 && first.requests > 0, true);
    const state = json(`select jsonb_build_object('agreement', (select status from app.ride_agreement
      where public_id = ${literal(passengerRide.agreement.agreement_id)}::uuid),
      'request', (select status from app.passenger_request where public_id = ${literal(passengerRide.request.request_id)}::uuid),
      'proposal', (select state from app.agreement_change_proposal where public_id = ${literal(proposal.proposal_id)}::uuid),
      'response', (select status from app.ride_response where public_id = ${literal(pending.response_id)}::uuid),
      'capacity', (select confirmed_seats from app.driver_offer_occurrence where public_id = ${literal(passengerRide.occurrence.occurrence_id)}::uuid));`);
    assert.deepEqual(state, { agreement: 'cancelled', request: 'cancelled', proposal: 'cancelled', response: 'stale', capacity: 0 });
    const replay = fingerprint();
    assert.deepEqual(json(`select ${invoke(0)};`), { schema_version: 1, agreements: 0, responses: 0, requests: 0, occurrences: 0, series: 0 });
    assert.equal(fingerprint(), replay, 'Phase retry rewrote history or duplicated events.');
    assert.equal((await rpc(clients[3], 'get_agreement_contacts', { p_agreement_id: passengerRide.agreement.agreement_id })) === null, true);
    assert.equal((await rpc(clients[3], 'current_notifications')).some((item) => item.object_id === passengerRide.agreement.agreement_id
      && item.event_type === 'ride.cancelled'), true);

    const closingMarker = `deletion-commit-${randomUUID()}`;
    const closing = sqlAsync(`begin; set application_name = ${literal(closingMarker)}; ${deleting(3)}
      do $$ declare result jsonb; begin result := ${invoke(3)};
        if not ((result->>'agreements')::integer > 0 and (result->>'responses')::integer > 0
          and (result->>'occurrences')::integer > 0 and (result->>'series')::integer > 0) then
          raise exception 'Synthetic driver closure did not exercise the expected sources.';
        end if; end $$; select pg_sleep(5); commit;`);
    const racingKey = randomUUID();
    let pendingConfirmation;
    try {
      let ready = false;
      for (let attempt = 0; attempt < 50; attempt += 1) {
        ready = sql(`select exists(select 1 from pg_stat_activity where application_name = ${literal(closingMarker)} and wait_event = 'PgSleep');`) === 't';
        if (ready) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(ready, true, 'Driver closure fixture did not hold the completed transaction.');
      // Real HTTP starts while closure is uncommitted; its response-row wait
      // must recheck the committed terminal state, not create a late agreement.
      pendingConfirmation = clients[2].schema('api').rpc('confirm_ride_response', {
        p_client_key: racingKey, p_response_id: racingResponse.response_id,
      }).abortSignal(AbortSignal.timeout(12_000)).then((result) => result);
      let blocked = false;
      for (let attempt = 0; attempt < 50; attempt += 1) {
        blocked = sql(`select exists(select 1 from pg_stat_activity as waiter
          where waiter.query like '%confirm_ride_response%' and exists(select 1 from pg_stat_activity as holder
            where holder.application_name = ${literal(closingMarker)} and holder.pid = any(pg_blocking_pids(waiter.pid))));`) === 't';
        if (blocked) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(blocked, true, 'Actual counterparty confirmation did not wait for the closure transaction.');
      const late = await pendingConfirmation;
      assert.equal(Boolean(late.error), true, 'Concurrent counterparty confirmation survived deletion closure.');
      assert.equal(['P0002', '42501'].includes(late.error.code), true);
    } finally {
      if (pendingConfirmation) await pendingConfirmation;
      await closing;
    }
    assert.equal(sql(`select count(*) from app.ride_agreement where response_id = ${internal('ride_response', racingResponse.response_id)};`), '0');
    assert.equal(sql(`select count(*) from private.transport_operation where actor_account_id = ${subject(2)}
      and operation_type = 'confirm_ride_response' and client_key = ${literal(racingKey)}::uuid;`), '0');
    const peer = json(`select jsonb_build_object('full', (select status from app.passenger_request
      where public_id = ${literal(full.request.request_id)}::uuid), 'partial', (select status from app.passenger_request
      where public_id = ${literal(partialRequest.request_id)}::uuid), 'remaining', (select remaining_passengers from app.passenger_request
      where public_id = ${literal(partialRequest.request_id)}::uuid), 'awaiting', (select status from app.ride_response
      where public_id = ${literal(awaiting.response_id)}::uuid), 'capacity', (select confirmed_seats from app.driver_offer_occurrence
      where public_id = ${literal(partialOffer.occurrence_id)}::uuid));`);
    assert.deepEqual(peer, { full: 'restore', partial: 'active', remaining: 3, awaiting: 'stale', capacity: 0 });
    const after = fingerprint();
    assert.deepEqual(json(`select ${invoke(3)};`), { schema_version: 1, agreements: 0, responses: 0, requests: 0, occurrences: 0, series: 0 });
    assert.equal(fingerprint(), after);
    assert.equal(sql(`select count(*) from app.passenger_request where author_account_id = ${subject(0)}
      and status in ('draft', 'verification', 'active', 'partial', 'fulfilled', 'restore');`), '0');
    assert.equal(sql(`select count(*) from app.driver_offer_occurrence where author_account_id = ${subject(3)}
      and status in ('draft', 'verification', 'active', 'full');`), '0');
    for (const [index, agreementId] of [[2, full.agreement.agreement_id], [1, partialAgreement.agreement_id]]) {
      assert.equal((await rpc(clients[index], 'get_agreement_contacts', { p_agreement_id: agreementId })) === null, true);
      assert.equal((await rpc(clients[index], 'get_agreement_exact_place', { p_agreement_id: agreementId })) === null, true);
      assert.equal((await rpc(clients[index], 'current_notifications')).some((item) => item.object_id === agreementId && item.event_type === 'ride.cancelled'), true);
    }
  } finally {
    sql(`update app.account as account set status = source.status, updated_at = source.updated_at, deleted_at = source.deleted_at
      from jsonb_populate_recordset(null::app.account, ${literal(profile)}::jsonb) as source where account.id = source.id;`);
  }
  assert.equal(sql(`select jsonb_agg(to_jsonb(item) order by id) from app.account as item where id in (${accounts});`), profile);
  assert.equal(preserved(), immutable, 'Transport closure changed immutable snapshots/contacts/places or prior terminal history.');
  const definition = () => sql(`select jsonb_build_object('oid', oid, 'body', md5(pg_get_functiondef(oid)),
    'acl', proacl::text, 'mode', provolatile, 'definer', prosecdef, 'config', proconfig)
    from pg_proc where oid = 'app.close_deleting_account_transport(uuid)'::regprocedure;`);
  const expected = definition();
  sql(readFileSync(new URL('../supabase/migrations/20261201100000_deletion_transport_closure.sql', import.meta.url), 'utf8'));
  assert.equal(definition(), expected);
  assert.equal(sql(`select count(*) from pg_proc where oid = 'app.close_deleting_account_transport(uuid)'::regprocedure
    and not prosecdef and provolatile = 'v' and proconfig @> array['search_path=""'];`), '1');
  process.stdout.write('Deletion transport closure verified: ungranted deleting-only phase, busy-graph refusal, late atomic rollback, both roles, capacity, explicit restoration, pending proposals/responses, existing notifications, exact-once retry and migration/ACL replay.\n');
}
