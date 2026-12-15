create schema payments_core;

create table payments_core.records (
  body jsonb not null,
  kind text collate pg_catalog."C" generated always as (body ->> 'type') stored,
  id text collate pg_catalog."C" generated always as (body ->> 'id') stored,
  version bigint generated always as ((body ->> 'version')::bigint) stored not null,
  checkout_order text collate pg_catalog."C" generated always as (body #>> '{order,id}') stored,
  checkout_sequence bigint generated always as ((body ->> 'sequence')::bigint) stored,
  check_ms bigint generated always as ((body ->> 'nextCheckAtMs')::bigint) stored,
  due_ms bigint generated always as ((body ->> 'dueAtMs')::bigint) stored,
  held_ms bigint generated always as (
    case when body #>> '{disposition,status}' = 'held'
          and body #> '{disposition,hold,resolution}' = 'null'::jsonb
         then (body #>> '{disposition,hold,heldAtMs}')::bigint end
  ) stored,
  primary key (kind, id)
);

alter table payments_core.records enable row level security;
revoke all on schema payments_core from public;
revoke all on payments_core.records from public;

create index latest_checkout on payments_core.records (checkout_order, checkout_sequence desc)
  where kind = 'checkout';
create index due_checkouts on payments_core.records (check_ms, id)
  where kind = 'checkout' and check_ms is not null;
create index due_effects on payments_core.records (due_ms, id)
  where kind = 'effect' and due_ms is not null;
create index open_holds on payments_core.records (held_ms, id)
  where kind = 'payment' and held_ms is not null;

create function public.payments_core_commit(records jsonb) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  item jsonb;
  next_version bigint;
begin
  -- A duplicate is a caller error even if an earlier write would conflict.
  if exists (
    select 1 from pg_catalog.jsonb_array_elements(records) as r
    group by (r ->> 'type') collate pg_catalog."C", (r ->> 'id') collate pg_catalog."C"
    having pg_catalog.count(*) > 1
  ) then
    raise exception 'commit writes the same key twice';
  end if;

  for item in
    select r from pg_catalog.jsonb_array_elements(records) as r
    order by (r ->> 'type') collate pg_catalog."C", (r ->> 'id') collate pg_catalog."C"
  loop
    next_version := (item ->> 'version')::bigint;
    if next_version is null or next_version not between 1 and 9007199254740991 then
      raise exception 'invalid record version';
    elsif next_version = 1 then
      insert into payments_core.records (body) values (item) on conflict (kind, id) do nothing;
    else
      update payments_core.records set body = item
      where kind = item ->> 'type' and id = item ->> 'id' and version = next_version - 1;
    end if;
    if not found then
      raise sqlstate 'PC001';
    end if;
  end loop;
  return true;
-- Roll back every earlier write in this block. Other database errors reach the caller.
exception when sqlstate 'PC001' then
  return false;
end
$$;

create function public.payments_core_get(record_type text, record_id text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select body from payments_core.records where kind = record_type and id = record_id
$$;

create function public.payments_core_latest_checkout(order_id text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select body from payments_core.records where kind = 'checkout' and checkout_order = order_id
  order by checkout_sequence desc limit 1
$$;

create function public.payments_core_due_checkouts(now_ms bigint, max_rows integer) returns setof jsonb
language sql stable security definer set search_path = '' as $$
  select body from payments_core.records where kind = 'checkout' and check_ms <= now_ms
  order by check_ms, id limit max_rows
$$;

create function public.payments_core_due_effects(now_ms bigint, max_rows integer) returns setof jsonb
language sql stable security definer set search_path = '' as $$
  select body from payments_core.records where kind = 'effect' and due_ms <= now_ms
  order by due_ms, id limit max_rows
$$;

create function public.payments_core_open_holds(max_rows integer) returns setof jsonb
language sql stable security definer set search_path = '' as $$
  select body from payments_core.records where kind = 'payment' and held_ms is not null
  order by held_ms, id limit max_rows
$$;

-- Supabase can grant privileges by default. Plain Postgres may have none of these roles.
do $$
declare
  role_name text;
  functions constant text := 'public.payments_core_commit(jsonb), public.payments_core_get(text,text),
    public.payments_core_latest_checkout(text), public.payments_core_due_checkouts(bigint,integer),
    public.payments_core_due_effects(bigint,integer), public.payments_core_open_holds(integer)';
begin
  execute 'revoke all on function ' || functions || ' from public';
  for role_name in select rolname from pg_catalog.pg_roles where rolname in ('anon', 'authenticated', 'service_role')
  loop
    execute pg_catalog.format('revoke all on schema payments_core from %I', role_name);
    execute pg_catalog.format('revoke all on payments_core.records from %I', role_name);
    if role_name = 'service_role' then
      execute 'grant execute on function ' || functions || ' to service_role';
    else
      execute pg_catalog.format('revoke all on function %s from %I', functions, role_name);
    end if;
  end loop;
end
$$;
