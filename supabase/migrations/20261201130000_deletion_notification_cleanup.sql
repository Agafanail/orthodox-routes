-- All subscription states can contain a destination/key, including revoked rows.
create index if not exists push_subscription_account_cleanup on private.push_subscription(account_id, id);

-- Registration/preference RPCs may already be waiting on an idempotency lock
-- when deletion starts. Pin lifecycle after that wait, before receipts or writes.
do $$ declare routine record; definition text; anchor text; checked_count integer := 0;
begin
  for routine in select oid from pg_proc where oid in (
    'api.upsert_push_subscription(text,text,text,integer,text,uuid)'::regprocedure,
    'api.update_notification_preference(boolean,boolean,uuid,uuid)'::regprocedure)
  loop
    checked_count := checked_count + 1;
    definition := pg_get_functiondef(routine.oid);
    if position('Notification capability account is unavailable.' in definition) = 0 then
      anchor := '  prior := app.notification_operation_result(';
      if position(anchor in definition) = 0 or position('pg_advisory_xact_lock' in definition) = 0 then
        raise exception using errcode = '55000', message = 'Unexpected notification capability mutation definition.';
      end if;
      definition := replace(definition, anchor, '  perform 1 from app.account where id = actor_id for share;
  if not found then raise exception using errcode = ''42501'', message = ''Notification capability account is unavailable.''; end if;
  perform app.current_actor_id();
' || anchor);
    end if;
    execute definition;
  end loop;
  if checked_count <> 2 then raise exception using errcode = '55000', message = 'Unexpected notification capability mutation inventory.'; end if;
end; $$;
alter function api.upsert_push_subscription(text,text,text,integer,text,uuid) set lock_timeout = '5s';
alter function api.update_notification_preference(boolean,boolean,uuid,uuid) set lock_timeout = '5s';

-- Trusted deletion phase only. Consent, lifecycle transition and orchestration
-- belong to the caller; no API/service/operator capability is granted here.
create or replace function app.clear_deleting_account_notification_capabilities(p_account_id uuid)
returns jsonb language plpgsql volatile security invoker set search_path = '' set lock_timeout = '5s'
as $$
declare evaluated_at timestamptz; job_count integer; delivery_count integer;
  destination_count integer; subscription_count integer; preference_count integer; operation_count integer;
begin
  if p_account_id is null then raise exception using errcode = '22023', message = 'A deletion subject is required.'; end if;
  perform 1 from app.account where id = p_account_id for update nowait;
  if not found or not exists(select 1 from app.account where id = p_account_id and status = 'deleting') then
    raise exception using errcode = 'P0002', message = 'The deletion subject is unavailable.';
  end if;
  -- The producer's recipient SHARE fence prevents new private copies after this
  -- lifecycle boundary. Refuse occupied rows instead of waiting in a competing
  -- source/worker lock order; the caller must roll back and retry the whole phase.
  perform 1 from private.notification_preference where account_id = p_account_id for update nowait;
  perform 1 from private.push_subscription where account_id = p_account_id order by id for update nowait;
  perform 1 from app.notification where recipient_account_id = p_account_id order by id for update nowait;
  perform 1 from app.outbox_job as job join app.notification_delivery as delivery on delivery.id = job.payload_reference
    join app.notification as notification on notification.id = delivery.notification_id
    where notification.recipient_account_id = p_account_id order by job.id for update of job nowait;
  perform 1 from app.notification_delivery as delivery join app.notification as notification on notification.id = delivery.notification_id
    where notification.recipient_account_id = p_account_id order by delivery.id for update of delivery nowait;
  perform 1 from private.notification_destination as destination join app.notification_delivery as delivery on delivery.id = destination.delivery_id
    join app.notification as notification on notification.id = delivery.notification_id
    where notification.recipient_account_id = p_account_id order by destination.delivery_id for update of destination nowait;
  perform 1 from private.notification_operation where actor_account_id = p_account_id
    order by operation_type, client_key for update nowait;
  -- Subscription ownership is immutable through the existing guarded upsert.
  -- Refuse a corrupt cross-recipient FK rather than SET NULL on another account's
  -- delivery when deleting the subscription.
  if exists(select 1 from private.push_subscription as subscription
    join app.notification_delivery as delivery on delivery.subscription_id = subscription.id
    join app.notification as notification on notification.id = delivery.notification_id
    where subscription.account_id = p_account_id and notification.recipient_account_id <> p_account_id) then
    raise exception using errcode = '55000', message = 'Notification capability ownership is inconsistent.';
  end if;

  evaluated_at := clock_timestamp();
  -- Preserve every known accepted/delivered fact. Suppression means no further
  -- attempt is authorized; it cannot retract an in-flight provider operation.
  update app.outbox_job as job set
    state = case when delivery.sent_at is not null or delivery.delivered_at is not null or delivery.state in ('sent', 'delivered') then 'sent'
      when delivery.state = 'permanent_failure' then 'dead' else 'suppressed' end,
    lock_owner = null, lock_deadline = null, completed_at = coalesce(job.completed_at, evaluated_at), updated_at = evaluated_at,
    last_safe_error = case when delivery.sent_at is not null or delivery.delivered_at is not null or delivery.state in ('sent', 'delivered') then null
      when delivery.state = 'permanent_failure' then coalesce(job.last_safe_error, 'delivery_terminal') else 'recipient_deleted' end
    from app.notification_delivery as delivery join app.notification as notification on notification.id = delivery.notification_id
    where job.payload_reference = delivery.id and notification.recipient_account_id = p_account_id
      and job.state in ('queued', 'retry', 'claimed');
  get diagnostics job_count = row_count;
  update app.notification_delivery as delivery set
    state = case when delivery.delivered_at is not null then 'delivered' when delivery.sent_at is not null then 'sent' else 'suppressed' end,
    safe_failure_class = case when delivery.sent_at is not null or delivery.delivered_at is not null then null else 'recipient_deleted' end,
    updated_at = evaluated_at
    from app.notification as notification where notification.id = delivery.notification_id
      and notification.recipient_account_id = p_account_id and delivery.state in ('queued', 'claimed', 'temporary_failure');
  get diagnostics delivery_count = row_count;
  delete from private.notification_destination as destination using app.notification_delivery as delivery, app.notification as notification
    where destination.delivery_id = delivery.id and delivery.notification_id = notification.id and notification.recipient_account_id = p_account_id;
  get diagnostics destination_count = row_count;
  delete from private.push_subscription where account_id = p_account_id;
  get diagnostics subscription_count = row_count;
  delete from private.notification_operation where actor_account_id = p_account_id;
  get diagnostics operation_count = row_count;
  delete from private.notification_preference where account_id = p_account_id;
  get diagnostics preference_count = row_count;
  return jsonb_build_object('schema_version', 1, 'jobs', job_count, 'deliveries', delivery_count,
    'destinations', destination_count, 'subscriptions', subscription_count, 'operations', operation_count, 'preferences', preference_count);
end; $$;
revoke all on function app.clear_deleting_account_notification_capabilities(uuid)
  from public, anon, authenticated, service_role, orthodox_routes_church_operator;
comment on function app.clear_deleting_account_notification_capabilities(uuid) is
  'Unexposed deleting-only atomic notification capability erasure; preserves safe history/known acceptance, refuses busy or cross-owned graphs and does not retract in-flight sends or authorize deletion.';
