-- A genuine Auth soft deletion revokes sessions/refresh, but an already issued
-- JWT can still pass stateless signature verification until expiry. Reject that
-- canonical source state even before an application account has been created.
do $$
declare item record; definition text;
begin
  for item in select * from (values
    ('app.current_actor_id()',
      '  -- Refuse deleting/deleted subjects before private application access.',
      '  if exists (select 1 from auth.users as identity where identity.id = actor_id and identity.deleted_at is not null) then
    raise exception using errcode = ''42501'', message = ''Application account is unavailable.'';
  end if;
  -- Refuse deleting/deleted subjects before private application access.',
      'identity.id = actor_id and identity.deleted_at is not null'),
    ('app.current_email_is_verified(uuid)',
      'and identity.email_confirmed_at is not null',
      'and identity.deleted_at is null and identity.email_confirmed_at is not null',
      'identity.deleted_at is null')
  ) as patches(signature, anchor, replacement, marker)
  loop
    definition := pg_get_functiondef(item.signature::regprocedure);
    if position(item.marker in definition) > 0 then
      if length(definition) - length(replace(definition, item.marker, '')) <> length(item.marker)
        or position(item.replacement in definition) = 0 then
        raise exception using errcode = '55000', message = 'Unexpected deleted identity guard.';
      end if;
      continue;
    end if;
    if length(definition) - length(replace(definition, item.anchor, '')) <> length(item.anchor) then
      raise exception using errcode = '55000', message = 'Unexpected identity source definition.';
    end if;
    execute replace(definition, item.anchor, item.replacement);
  end loop;
end; $$;
