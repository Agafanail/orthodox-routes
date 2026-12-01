-- Fresh recipient state is required at a private delivery handoff, including
-- legacy set-returning claim paths after their delivery-row waits. PL/pgSQL
-- VOLATILE obtains a fresh snapshot; this helper does not write or take locks.
create or replace function app.notification_recipient_available(p_account_id uuid, p_delivery_id uuid default null)
returns boolean language plpgsql volatile security invoker set search_path = ''
as $$
declare available boolean;
begin
  select exists (select 1 from app.account as account join auth.users as identity on identity.id = account.id
    where account.id = p_account_id and account.status not in ('deleting', 'deleted') and identity.deleted_at is null
      and (p_delivery_id is null or exists (select 1 from app.notification_delivery as delivery
        join app.notification as notification on notification.id = delivery.notification_id
        where delivery.id = p_delivery_id and notification.recipient_account_id = account.id))) into available;
  return available;
end; $$;
revoke all on function app.notification_recipient_available(uuid,uuid)
  from public, anon, authenticated, service_role, orthodox_routes_church_operator;

do $$
declare definition text; signature text; anchor text; guard text;
begin
  definition := pg_get_functiondef('app.create_notification(uuid,text,text,uuid,text,text,jsonb,integer)'::regprocedure);
  anchor := '  select * into preference from private.notification_preference';
  guard := $producer$  -- Pin recipient lifecycle before reading preference or copying destinations.
  perform 1 from app.account where id = requested_recipient for share;
  if found and not app.notification_recipient_available(requested_recipient, null) then return null; end if;
$producer$;
  if position(guard in definition) = 0 then
    if position('Pin recipient lifecycle' in definition) > 0
      or length(definition) - length(replace(definition, anchor, '')) <> length(anchor) then
      raise exception using errcode = '55000', message = 'Unexpected notification producer definition.';
    end if;
    execute replace(definition, anchor, guard || anchor);
  end if;

  foreach signature in array array['ops.claim_notification_jobs(uuid,integer)', 'ops.claim_notification_jobs_v2(uuid,integer,text[])'] loop
    definition := pg_get_functiondef(signature::regprocedure);
    anchor := 'and job.attempt_count < 5';
    guard := 'and exists (select 1 from app.notification_delivery as lifecycle_delivery
        join app.notification as lifecycle_notification on lifecycle_notification.id = lifecycle_delivery.notification_id
        where lifecycle_delivery.id = job.payload_reference
          and app.notification_recipient_available(lifecycle_notification.recipient_account_id, lifecycle_delivery.id))';
    if position(guard in definition) = 0 then
      if position('lifecycle_delivery' in definition) > 0
        or length(definition) - length(replace(definition, anchor, '')) <> length(anchor) then
        raise exception using errcode = '55000', message = 'Unexpected notification candidate definition.';
      end if;
      definition := replace(definition, anchor, anchor || E'\n      ' || guard);
    end if;
    -- Bind the final check to the claimed_delivery CTE output, so the planner
    -- cannot evaluate it on a notification scan before the delivery-row wait.
    anchor := 'left join private.push_subscription as subscription on subscription.id = delivery.subscription_id;';
    guard := 'where app.notification_recipient_available(notification.recipient_account_id, delivery.id);';
    if position(guard in definition) = 0 then
      if length(definition) - length(replace(definition, anchor, '')) <> length(anchor) then
        raise exception using errcode = '55000', message = 'Unexpected notification disclosure definition.';
      end if;
      definition := replace(definition, anchor, rtrim(anchor, ';') || E'\n  ' || guard);
    end if;
    execute definition;
  end loop;

  definition := pg_get_functiondef('api.notification_worker_claim_job_v3(uuid,text[])'::regprocedure);
  anchor := '  -- A separate statement observes the completed helper''s current write, not its outer snapshot.';
  guard := $handoff$  -- Recheck after the selected bridge's additional Auth/contact/delivery waits.
  if not exists (select 1 from app.notification as notification
    where notification.id = current_delivery.notification_id
      and app.notification_recipient_available(notification.recipient_account_id, current_delivery.id)) then return null; end if;
$handoff$;
  if position(guard in definition) = 0 then
    if position('Recheck after the selected bridge' in definition) > 0
      or position('-- Current notification preference handoff.' in definition) = 0
      or length(definition) - length(replace(definition, anchor, '')) <> length(anchor) then
      raise exception using errcode = '55000', message = 'Unexpected notification handoff definition.';
    end if;
    execute replace(definition, anchor, guard || anchor);
  end if;
end; $$;
alter function app.create_notification(uuid,text,text,uuid,text,text,jsonb,integer) set lock_timeout = '5s';
