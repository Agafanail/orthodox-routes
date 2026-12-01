-- Own final-administrator assistance intake, before destructive deletion consent.
-- Reviewed operational cases and owner capabilities remain separately protected.
create table if not exists ops.deletion_administration_assistance (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references app.account(id) on delete restrict,
  church_id uuid not null references app.church(id) on delete restrict,
  target_membership_id uuid not null unique references app.church_admin_membership(id) on delete restrict,
  support_reference text not null check (support_reference ~ '^[A-Z0-9][A-Z0-9._-]{3,63}$'),
  requested_at timestamptz not null default clock_timestamp()
);
create index if not exists deletion_administration_assistance_own_history
  on ops.deletion_administration_assistance(account_id, requested_at, id);
alter table ops.deletion_administration_assistance enable row level security;
alter table ops.deletion_administration_assistance force row level security;
revoke all on table ops.deletion_administration_assistance from public, anon, authenticated, service_role, orthodox_routes_church_operator;

do $$
declare item record; expression text;
begin
  for item in select * from (values
    ('audit_event_action_type_check', 'church.administration_assistance_requested',
      'action_type = ''church.administration_assistance_requested'''),
    ('audit_event_target_shape', 'church.administration_assistance_requested',
      'target_type = ''church'' and action_type = ''church.administration_assistance_requested'''),
    ('audit_event_changed_fields_check', 'administration_assistance',
      'action_type = ''church.administration_assistance_requested'' and changed_fields = array[''administration_assistance'']::text[]')
  ) as additions(constraint_name, marker, extension)
  loop
    select pg_get_expr(conbin, conrelid) into strict expression from pg_constraint
      where conrelid = 'ops.audit_event'::regclass and conname = item.constraint_name;
    if position(item.marker in expression) > 0 then continue; end if;
    execute format('alter table ops.audit_event drop constraint %I', item.constraint_name);
    execute format('alter table ops.audit_event add constraint %I check ((%s) or (%s))',
      item.constraint_name, expression, item.extension);
  end loop;
end; $$;

create or replace function app.deletion_administration_assistance_receipt(p_request_id uuid)
returns jsonb language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object('schema_version', 1, 'request_id', request.id,
    'church_id', church.public_id, 'membership_id', member.public_id,
    'support_reference', request.support_reference,
    'status', case when support_case.state = 'resolved' then 'resolved'
      when support_case.id is not null then 'under_review' else 'requested' end,
    'requested_at', request.requested_at, 'resolved_at', support_case.resolved_at)
  from ops.deletion_administration_assistance as request
    join app.church as church on church.id = request.church_id
    join app.church_admin_membership as member on member.id = request.target_membership_id
      and member.church_id = request.church_id and member.account_id = request.account_id
    left join ops.church_administration_case as support_case on support_case.target_membership_id = member.id
      and support_case.church_id = request.church_id
  where request.id = p_request_id;
$$;

create or replace function app.export_deletion_administration_assistance(p_actor_id uuid)
returns jsonb language sql stable security definer set search_path = ''
as $$
  select coalesce(jsonb_agg(app.deletion_administration_assistance_receipt(request.id)
    order by request.requested_at, request.id), '[]'::jsonb)
  from ops.deletion_administration_assistance as request where request.account_id = p_actor_id;
$$;

create or replace function api.current_deletion_administration_assistance()
returns jsonb language plpgsql stable security definer set search_path = ''
as $$
declare actor_id uuid := app.current_actor_id();
begin
  -- Evaluate the actor boundary even when there are no assistance records.
  return app.export_deletion_administration_assistance(actor_id);
end; $$;

create or replace function api.request_deletion_administration_assistance(p_church_id uuid)
returns jsonb language plpgsql volatile security definer set search_path = '' set lock_timeout = '5s'
as $$
declare actor_id uuid := app.current_actor_id(); internal_church_id uuid;
  member app.church_admin_membership%rowtype; request ops.deletion_administration_assistance%rowtype;
  request_id uuid; reference text; church_public_id uuid;
begin
  if p_church_id is null then raise exception using errcode = '22023', message = 'Administration assistance is unavailable.'; end if;
  perform pg_advisory_xact_lock(hashtextextended('account-deletion-confirmation:' || actor_id::text, 0));
  if app.lock_deletion_confirmation_email(actor_id) is null then
    raise exception using errcode = '42501', message = 'Administration assistance is unavailable.';
  end if;
  select id into internal_church_id from app.church where public_id = p_church_id;
  if not found then raise exception using errcode = '42501', message = 'Administration assistance is unavailable.'; end if;
  perform pg_advisory_xact_lock(hashtextextended('church-admin-slots:' || internal_church_id::text, 0));
  select public_id into church_public_id from app.church where id = internal_church_id for share;
  if not found then raise exception using errcode = '42501', message = 'Administration assistance is unavailable.'; end if;
  select * into member from app.church_admin_membership
    where church_id = internal_church_id and account_id = actor_id and status in ('active', 'transferring') for update;
  if not found then
    -- A completed membership lifecycle does not turn a recorded own request into
    -- another request or an error on retry. Its receipt remains a historical fact.
    select * into request from ops.deletion_administration_assistance
      where account_id = actor_id and church_id = internal_church_id
      order by requested_at desc, id desc limit 1 for update;
    if found then return app.deletion_administration_assistance_receipt(request.id); end if;
    raise exception using errcode = '42501', message = 'Administration assistance is unavailable.';
  end if;
  select * into request from ops.deletion_administration_assistance where target_membership_id = member.id for update;
  if found then
    if request.account_id <> actor_id or request.church_id <> internal_church_id then
      raise exception using errcode = '55000', message = 'Administration assistance is unavailable.';
    end if;
    return app.deletion_administration_assistance_receipt(request.id);
  end if;
  if (select count(*) from app.church_admin_membership where church_id = internal_church_id
      and status in ('active', 'transferring')) <> 1 then
    raise exception using errcode = 'PT409', message = 'Administration assistance is unavailable.';
  end if;
  -- SHARE source locks and the existing slot lock pin identity/standing and the
  -- selected membership. Fresh server time follows every source/request wait.
  perform app.require_recent_reauthentication_at(clock_timestamp());
  request_id := gen_random_uuid();
  reference := 'ADM-' || upper(replace(request_id::text, '-', ''));
  insert into ops.deletion_administration_assistance(id, account_id, church_id, target_membership_id, support_reference)
    values (request_id, actor_id, internal_church_id, member.id, reference) returning * into request;
  insert into ops.audit_event(event_key, actor_kind, actor_account_id, action_type, target_type, target_id, changed_fields)
    values ('deletion-administration-assistance:' || request.id::text || ':requested', 'account', actor_id,
      'church.administration_assistance_requested', 'church', church_public_id, array['administration_assistance']);
  return app.deletion_administration_assistance_receipt(request.id);
end; $$;

-- Resolve only a known intake for the separately authenticated operator. Lock
-- church/slot before the intake row, matching both native and requester order.
-- Existing reviewed references remain restricted to this operational boundary.
create or replace function ops.deletion_administration_assistance_target(p_request_id uuid)
returns jsonb language plpgsql volatile security definer set search_path = '' set lock_timeout = '5s'
as $$
declare candidate ops.deletion_administration_assistance%rowtype;
  request ops.deletion_administration_assistance%rowtype; church_public_id uuid; member_public_id uuid; reference text;
begin
  if session_user in ('authenticator', 'anon', 'authenticated', 'service_role') then
    raise exception using errcode = '42501', message = 'Separate operational authentication is required.';
  end if;
  select * into candidate from ops.deletion_administration_assistance where id = p_request_id;
  if not found then raise exception using errcode = 'P0002', message = 'Administration assistance is unavailable.'; end if;
  perform pg_advisory_xact_lock(hashtextextended('church-admin-slots:' || candidate.church_id::text, 0));
  select public_id into church_public_id from app.church where id = candidate.church_id for update;
  if not found then raise exception using errcode = 'P0002', message = 'Administration assistance is unavailable.'; end if;
  select * into request from ops.deletion_administration_assistance where id = candidate.id for share;
  if not found or request.church_id <> candidate.church_id or request.target_membership_id <> candidate.target_membership_id
    or request.account_id <> candidate.account_id or request.support_reference <> candidate.support_reference then
    raise exception using errcode = 'PT409', message = 'Administration assistance requires review.';
  end if;
  select public_id into member_public_id from app.church_admin_membership
    where id = request.target_membership_id and church_id = request.church_id and account_id = request.account_id;
  if not found then raise exception using errcode = 'PT409', message = 'Administration assistance requires review.'; end if;
  select support_reference into reference from ops.church_administration_case
    where target_membership_id = request.target_membership_id and church_id = request.church_id;
  return jsonb_build_object('church_id', church_public_id, 'membership_id', member_public_id,
    'support_reference', coalesce(reference, request.support_reference), 'assistance_reference', request.support_reference);
end; $$;

create or replace function ops.prepare_deletion_assistance_archival(p_request_id uuid)
returns jsonb language plpgsql volatile security definer set search_path = '' set lock_timeout = '5s'
as $$
declare target jsonb;
begin
  target := ops.deletion_administration_assistance_target(p_request_id);
  return ops.prepare_church_administration_archival((target->>'church_id')::uuid,
    (target->>'membership_id')::uuid, target->>'support_reference')
    || jsonb_build_object('assistance_request_id', p_request_id, 'assistance_reference', target->>'assistance_reference');
end; $$;

create or replace function ops.prepare_deletion_assistance_replacement(p_request_id uuid, p_replacement_account_id uuid)
returns jsonb language plpgsql volatile security definer set search_path = '' set lock_timeout = '5s'
as $$
declare target jsonb;
begin
  target := ops.deletion_administration_assistance_target(p_request_id);
  return ops.prepare_church_administration_replacement((target->>'church_id')::uuid,
    (target->>'membership_id')::uuid, p_replacement_account_id, target->>'support_reference')
    || jsonb_build_object('assistance_request_id', p_request_id, 'assistance_reference', target->>'assistance_reference');
end; $$;

-- Preserve every existing export section, signature, account guard and ACL.
do $$
declare definition text; anchor text := '''personal_blocks'', (';
begin
  definition := pg_get_functiondef('api.export_current_account_data()'::regprocedure);
  if position('app.export_deletion_administration_assistance(actor_id)' in definition) > 0 then return; end if;
  if length(definition) - length(replace(definition, anchor, '')) <> length(anchor) then
    raise exception using errcode = '55000', message = 'Unexpected account export definition.';
  end if;
  execute replace(definition, anchor,
    '''deletion_administration_assistance'', app.export_deletion_administration_assistance(actor_id), ' || anchor);
end; $$;

revoke all on function app.deletion_administration_assistance_receipt(uuid), app.export_deletion_administration_assistance(uuid),
  api.current_deletion_administration_assistance(), api.request_deletion_administration_assistance(uuid),
  ops.deletion_administration_assistance_target(uuid), ops.prepare_deletion_assistance_archival(uuid),
  ops.prepare_deletion_assistance_replacement(uuid,uuid)
  from public, anon, authenticated, service_role, orthodox_routes_church_operator;
grant execute on function api.current_deletion_administration_assistance(), api.request_deletion_administration_assistance(uuid) to authenticated;
grant execute on function ops.prepare_deletion_assistance_archival(uuid), ops.prepare_deletion_assistance_replacement(uuid,uuid)
  to orthodox_routes_church_operator;
