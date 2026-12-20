create index unhandled_events on payments_core.records (((body->>'receivedAtMs')::bigint) desc)
  where kind='providerEvent' and not body ? 'handled';
create index order_evidence on payments_core.records ((body->'account'),(body->>'orderId')) where kind='providerEvent';
create index capture_evidence on payments_core.records ((body->'account'),(body->>'captureId')) where kind='providerEvent';
create index dispute_evidence on payments_core.records using gin ((body->'captureIds')) where kind='providerEvent';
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

-- Empty predicates cannot be protected by a row lock on records. Both the
-- evidence writer and the grant transaction update the same order/capture
-- guards. Under REPEATABLE READ a concurrent winner causes SQLSTATE 40001.
create table payments_core.grant_guards (
  guard_key jsonb primary key,
  revision bigint not null default 1
);
alter table payments_core.grant_guards enable row level security;
revoke all on payments_core.grant_guards from public;

create function public.payments_core_touch_grant(acct jsonb, order_id text, capture_ids text[]) returns void
language sql volatile security definer set search_path = '' as $$
  insert into payments_core.grant_guards as g (guard_key)
  select distinct jsonb_build_array(acct, scope, ref)
  from (
    select 'order' as scope, order_id as ref
    union all select 'capture', unnest(capture_ids)
  ) keys where ref is not null order by 1
  on conflict (guard_key) do update set revision = g.revision + 1
$$;

create function payments_core.guard_evidence() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform public.payments_core_touch_grant(
    new.body->'account', new.body->>'orderId',
    array_append(array(select jsonb_array_elements_text(new.body->'captureIds')), new.body->>'captureId')
  );
  return new;
end
$$;
create trigger guard_evidence after insert or update on payments_core.records
  for each row when (new.kind in ('providerEvent','readMark')) execute function payments_core.guard_evidence();

create function public.payments_core_grant_get(record_type text, record_id text) returns jsonb
language sql volatile security definer set search_path = '' as $$
  -- Match payments_core_commit's (kind, id) order. Discover the checkout
  -- from the repeatable-read snapshot without first locking its payment.
  select 1 from payments_core.records
  where record_type='payment' and kind='checkout' and id=(
    select body->>'checkoutId' from payments_core.records where kind='payment' and id=record_id
  ) for share;
  select body from payments_core.records where kind=record_type and id=record_id for share
$$;

do $$
declare
  role_name text;
  functions constant text := 'public.payments_core_unhandled_events(), public.payments_core_order_events(text,text,text), public.payments_core_open_marks(text,text), public.payments_core_stale_marks(bigint), public.payments_core_grant_get(text,text), public.payments_core_touch_grant(jsonb,text,text[])';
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
