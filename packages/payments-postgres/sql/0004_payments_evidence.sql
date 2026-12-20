create index unhandled_events on payments_core.records (((body->>'receivedAtMs')::bigint) desc)
  where kind='providerEvent' and not body ? 'handled';
create index order_evidence on payments_core.records ((body->'account'),(body->>'orderId')) where kind='providerEvent';
create index capture_evidence on payments_core.records ((body->'account'),(body->>'captureId')) where kind='providerEvent';
create index open_order_marks on payments_core.records ((body->'account'),(body->>'orderId'))
  where kind='readMark' and not body ? 'closedAtMs';
create index stale_marks on payments_core.records (((body->>'openedAtMs')::bigint))
  where kind='readMark' and not body ? 'closedAtMs';

create function public.payments_core_unhandled_events() returns setof jsonb
language sql stable security definer set search_path = '' as $$
  select body from payments_core.records where kind='providerEvent' and not body ? 'handled'
  order by (body->>'receivedAtMs')::bigint desc
$$;
create function public.payments_core_order_events(acct text, order_id text, capture_id text) returns setof jsonb
language sql stable security definer set search_path = '' as $$
  select body from payments_core.records where kind='providerEvent' and body->'account'=acct::jsonb
    and (body->>'orderId'=order_id or body->>'captureId'=capture_id or body->'captureIds' ? capture_id)
$$;
create function public.payments_core_open_marks(acct text, order_id text) returns setof jsonb
language sql stable security definer set search_path = '' as $$
  select body from payments_core.records where kind='readMark' and not body ? 'closedAtMs'
    and body->'account'=acct::jsonb and body->>'orderId'=order_id
$$;
create function public.payments_core_stale_marks(until_ms bigint) returns setof jsonb
language sql stable security definer set search_path = '' as $$
  select body from payments_core.records where kind='readMark' and not body ? 'closedAtMs'
    and (body->>'openedAtMs')::bigint <= until_ms
$$;

do $$
declare
  role_name text;
  functions constant text := 'public.payments_core_unhandled_events(), public.payments_core_order_events(text,text,text), public.payments_core_open_marks(text,text), public.payments_core_stale_marks(bigint)';
begin
  execute 'revoke all on function ' || functions || ' from public';
  for role_name in select rolname from pg_catalog.pg_roles where rolname in ('anon', 'authenticated', 'service_role')
  loop
    if role_name = 'service_role' then
      execute 'grant execute on function ' || functions || ' to service_role';
    else
      execute pg_catalog.format('revoke all on function %s from %I', functions, role_name);
    end if;
  end loop;
end
$$;
