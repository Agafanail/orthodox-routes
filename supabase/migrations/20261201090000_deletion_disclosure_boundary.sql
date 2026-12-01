-- Deletion closes fresh disclosure for either participant, including completed
-- agreements inside the ordinary time window and pending proposed exact places.
-- Restricted standing remains distinct and does not close ordinary disclosure.
create or replace function app.agreement_disclosure_participants_available(p_agreement_id uuid)
returns boolean language sql stable security invoker set search_path = ''
as $$
  select exists (select 1 from app.ride_agreement as agreement
    join app.account as passenger on passenger.id = agreement.passenger_account_id
    join app.account as driver on driver.id = agreement.driver_account_id
    where agreement.id = p_agreement_id
      and passenger.status not in ('deleting', 'deleted') and driver.status not in ('deleting', 'deleted'));
$$;
revoke all on function app.agreement_disclosure_participants_available(uuid)
  from public, anon, authenticated, service_role, orthodox_routes_church_operator;

-- Preserve ownership, agreement states, deadlines, result shapes, function mode,
-- signature and ACL. Unexpected source shape fails rather than weakening a guard.
do $$
declare item record; definition text;
  marker text := 'app.agreement_disclosure_participants_available(agreement.id)';
begin
  for item in select * from (values
    ('api.get_agreement_contacts(uuid)',
      'or clock_timestamp() >= agreement.contact_visible_until',
      'or clock_timestamp() >= agreement.contact_visible_until or not app.agreement_disclosure_participants_available(agreement.id)'),
    ('api.get_agreement_exact_place(uuid)',
      'or clock_timestamp() >= agreement.exact_data_delete_due_at',
      'or clock_timestamp() >= agreement.exact_data_delete_due_at or not app.agreement_disclosure_participants_available(agreement.id)'),
    ('api.current_ride_agreements()',
      'and clock_timestamp() < agreement.contact_visible_until,',
      'and clock_timestamp() < agreement.contact_visible_until and app.agreement_disclosure_participants_available(agreement.id),'),
    ('api.get_my_trip_details(uuid)',
      'and clock_timestamp() < agreement.exact_data_delete_due_at;',
      'and clock_timestamp() < agreement.exact_data_delete_due_at and app.agreement_disclosure_participants_available(agreement.id);')
  ) as patches(signature, anchor, replacement)
  loop
    definition := pg_get_functiondef(item.signature::regprocedure);
    if position(marker in definition) > 0 then
      if length(definition) - length(replace(definition, marker, '')) <> length(marker) then
        raise exception using errcode = '55000', message = 'Unexpected participant disclosure guard.';
      end if;
      continue;
    end if;
    if length(definition) - length(replace(definition, item.anchor, '')) <> length(item.anchor) then
      raise exception using errcode = '55000', message = 'Unexpected agreement disclosure definition.';
    end if;
    execute replace(definition, item.anchor, item.replacement);
  end loop;
end; $$;
