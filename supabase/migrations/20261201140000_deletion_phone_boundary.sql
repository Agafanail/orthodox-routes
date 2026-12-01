-- Fresh post-wait lifecycle facts only. No account/Auth/contact worker locks.
create or replace function app.phone_delivery_subject_available(p_attempt_id uuid)
returns boolean language plpgsql volatile security invoker set search_path = ''
as $$ begin
  return exists(select 1 from ops.phone_verification_attempt as attempt
    join app.account as account on account.id = attempt.account_id
    join auth.users as identity on identity.id = account.id
    where attempt.id = p_attempt_id and account.status not in ('deleting', 'deleted') and identity.deleted_at is null);
end; $$;
revoke all on function app.phone_delivery_subject_available(uuid)
  from public, anon, authenticated, service_role, orthodox_routes_church_operator;

do $$ declare routine record; definition text; anchor text; replacement text; checked_count integer := 0;
begin
  for routine in select oid, proname from pg_proc where oid in (
    'ops.claim_phone_verification_delivery_target(uuid,uuid)'::regprocedure,
    'ops.claim_phone_verification_deliveries(uuid,integer)'::regprocedure,
    'api.phone_worker_claim_delivery(uuid,uuid)'::regprocedure,
    'api.phone_worker_claim_delivery_v2(uuid,uuid)'::regprocedure,
    'api.phone_worker_claim_delivery_v3(uuid,uuid)'::regprocedure)
  loop
    checked_count := checked_count + 1; definition := pg_get_functiondef(routine.oid);
    if position('app.phone_delivery_subject_available(' in definition) = 0 then
      case routine.proname
      when 'claim_phone_verification_delivery_target' then
        anchor := '  if attempt.state <> ''queued'' or attempt.expires_at <= evaluated_at then';
        if position(anchor in definition) = 0 then raise exception using errcode = '55000', message = 'Unexpected phone target guard.'; end if;
        definition := replace(definition, anchor, '  if not app.phone_delivery_subject_available(p_attempt_id) then return; end if;
' || anchor);
        anchor := '  return query select attempt.id, attempt.phone_e164, material.code, attempt.expires_at;';
        replacement := '  return query select attempt.id, attempt.phone_e164, material.code, attempt.expires_at
    where app.phone_delivery_subject_available(attempt.id);';
      when 'claim_phone_verification_deliveries' then
        anchor := '      and attempt.expires_at > now()';
        if position(anchor in definition) = 0 then raise exception using errcode = '55000', message = 'Unexpected phone batch candidate.'; end if;
        definition := replace(definition, anchor, anchor || '
      and app.phone_delivery_subject_available(attempt.id)');
        anchor := '  join ops.phone_verification_attempt as attempt on attempt.id = leased.attempt_id;';
        replacement := '  join ops.phone_verification_attempt as attempt on attempt.id = leased.attempt_id
  where app.phone_delivery_subject_available(leased.attempt_id);';
      when 'phone_worker_claim_delivery' then
        anchor := '  return query select * from ops.claim_phone_verification_delivery_target(p_attempt_id, p_lease_token);';
        replacement := '  return query select claimed.* from ops.claim_phone_verification_delivery_target(p_attempt_id, p_lease_token) as claimed
    where app.phone_delivery_subject_available(claimed.attempt_id);';
      when 'phone_worker_claim_delivery_v2' then
        anchor := '  join ops.phone_verification_attempt as attempt on attempt.id = claimed.attempt_id;';
        replacement := '  join ops.phone_verification_attempt as attempt on attempt.id = claimed.attempt_id
  where app.phone_delivery_subject_available(claimed.attempt_id);';
      when 'phone_worker_claim_delivery_v3' then
        anchor := '  return job || jsonb_build_object(';
        replacement := '  if not app.phone_delivery_subject_available((job->>''attempt_id'')::uuid) then return null; end if;
' || anchor;
      else raise exception using errcode = '55000', message = 'Unexpected phone delivery routine.';
      end case;
      if position(anchor in definition) = 0 then raise exception using errcode = '55000', message = 'Unexpected phone delivery handoff.'; end if;
      execute replace(definition, anchor, replacement);
    end if;
  end loop;
  if checked_count <> 5 then raise exception using errcode = '55000', message = 'Unexpected phone delivery inventory.'; end if;
end; $$;
alter function ops.claim_phone_verification_deliveries(uuid,integer) set lock_timeout = '5s';
comment on function app.phone_delivery_subject_available(uuid) is
  'Unexposed fresh App/Auth deletion check bound to an existing phone attempt; no worker source locks, physical erasure, provider retraction or public deletion authority.';
