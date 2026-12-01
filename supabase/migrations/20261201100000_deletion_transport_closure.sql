-- Trusted deletion phase only. No public/service/operator capability or lifecycle
-- transition is introduced: the caller must already own the deletion workflow.
create or replace function app.close_deleting_account_transport(p_account_id uuid)
returns jsonb language plpgsql volatile security invoker set search_path = ''
set lock_timeout = '5s'
as $$
declare evaluated_at timestamptz; item record; agreement_count integer := 0;
  response_count integer; request_count integer; occurrence_count integer; series_count integer;
begin
  if p_account_id is null then
    raise exception using errcode = '22023', message = 'A deletion subject is required.';
  end if;
  -- Conflict with positive participation's SHARE fence. NOWAIT throughout the
  -- graph avoids acquiring a second, incompatible domain lock order. A busy
  -- graph aborts this entire transaction; the trusted caller retries later.
  perform 1 from app.account where id = p_account_id for update nowait;
  if not found or not exists (select 1 from app.account where id = p_account_id and status = 'deleting') then
    raise exception using errcode = 'P0002', message = 'The deletion subject is unavailable.';
  end if;

  -- Freeze owned sources before discovery of responses/agreements. Counterparty
  -- creation and confirmation already lock these sources and recheck standing.
  perform 1 from app.driver_offer_series where author_account_id = p_account_id
    and status in ('draft', 'active', 'change_pending') order by id for update nowait;
  perform 1 from app.passenger_request where author_account_id = p_account_id
    and status in ('draft', 'verification', 'active', 'partial', 'fulfilled', 'restore') order by id for update nowait;
  perform 1 from app.driver_offer_occurrence where author_account_id = p_account_id
    and status in ('draft', 'verification', 'active', 'full') order by id for update nowait;
  perform 1 from app.ride_response where p_account_id in (passenger_account_id, driver_account_id)
    and status in ('draft', 'await_driver', 'await_passenger') order by id for update nowait;
  perform 1 from app.ride_agreement where p_account_id in (passenger_account_id, driver_account_id)
    and status in ('confirmed', 'change_pending') order by id for update nowait;
  -- Native cancellation also updates the peer's sources and pending proposals.
  -- Pre-lock them without waits before any domain write or notification trigger.
  perform 1 from app.passenger_request where id in (select passenger_request_id from app.ride_agreement
    where p_account_id in (passenger_account_id, driver_account_id) and status in ('confirmed', 'change_pending'))
    order by id for update nowait;
  perform 1 from app.driver_offer_occurrence where id in (select driver_occurrence_id from app.ride_agreement
    where p_account_id in (passenger_account_id, driver_account_id) and status in ('confirmed', 'change_pending'))
    order by id for update nowait;
  perform 1 from app.agreement_change_proposal where agreement_id in (select id from app.ride_agreement
    where p_account_id in (passenger_account_id, driver_account_id)) and state = 'pending' order by id for update nowait;

  evaluated_at := clock_timestamp();
  for item in select agreement.id from app.ride_agreement as agreement
    join app.ride_condition_snapshot as snapshot on snapshot.id = agreement.active_snapshot_id
    where p_account_id in (agreement.passenger_account_id, agreement.driver_account_id)
      and agreement.status in ('confirmed', 'change_pending') and snapshot.scheduled_arrival_at > evaluated_at
    order by agreement.id
  loop
    if not app.cancel_ride_agreement_internal(item.id, p_account_id, evaluated_at) then
      raise exception using errcode = '55000', message = 'Deletion transport closure could not complete.';
    end if;
    agreement_count := agreement_count + 1;
  end loop;

  -- Stale is the existing unavailable-source terminal state; accepted/history
  -- records remain intact. Private contextual sources are closed as well.
  update app.ride_response set status = 'stale', updated_at = evaluated_at, responded_at = evaluated_at
    where p_account_id in (passenger_account_id, driver_account_id) and status in ('draft', 'await_driver', 'await_passenger');
  get diagnostics response_count = row_count;
  update app.passenger_request set status = 'cancelled', closed_at = evaluated_at, updated_at = evaluated_at
    where author_account_id = p_account_id and status in ('draft', 'verification', 'active', 'partial', 'fulfilled', 'restore');
  get diagnostics request_count = row_count;
  update app.driver_offer_occurrence set status = 'cancelled', closed_at = evaluated_at, updated_at = evaluated_at
    where author_account_id = p_account_id and status in ('draft', 'verification', 'active', 'full');
  get diagnostics occurrence_count = row_count;
  update app.driver_offer_series set status = 'stopped', updated_at = evaluated_at
    where author_account_id = p_account_id and status in ('draft', 'active', 'change_pending');
  get diagnostics series_count = row_count;
  return jsonb_build_object('schema_version', 1, 'agreements', agreement_count, 'responses', response_count,
    'requests', request_count, 'occurrences', occurrence_count, 'series', series_count);
end;
$$;
revoke all on function app.close_deleting_account_transport(uuid)
  from public, anon, authenticated, service_role, orthodox_routes_church_operator;
comment on function app.close_deleting_account_transport(uuid) is
  'Unexposed atomic deletion transport phase; requires deleting standing, fails on a busy graph, reuses native future cancellation and leaves immutable history/private erasure to later phases.';
