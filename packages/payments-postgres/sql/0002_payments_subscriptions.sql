alter table payments_core.records
  add column account_provider text collate pg_catalog."C" generated always as (body #>> '{account,provider}') stored,
  add column account_merchant text collate pg_catalog."C" generated always as (body #>> '{account,merchantAccount}') stored,
  add column subscriber_customers jsonb generated always as (
    case when body ->> 'type' = 'subscriber'
         then pg_catalog.jsonb_path_query_array(body, '$.subscriptions[*].customerId ? (@.type() == "string")')
    end
  ) stored;

create index due_subscribers on payments_core.records (check_ms, id)
  where kind = 'subscriber' and check_ms is not null;
create index due_pending on payments_core.records (check_ms, id)
  where kind = 'pending' and check_ms is not null;
create index subscribers_by_customer on payments_core.records using gin (subscriber_customers pg_catalog.jsonb_path_ops)
  where kind = 'subscriber';

create function public.payments_core_due_subscribers(now_ms bigint, max_rows integer) returns setof jsonb
language sql stable security definer set search_path = '' as $$
  select body from payments_core.records where kind = 'subscriber' and check_ms <= now_ms
  order by check_ms, id limit max_rows
$$;

create function public.payments_core_due_pending(now_ms bigint, max_rows integer) returns setof jsonb
language sql stable security definer set search_path = '' as $$
  select body from payments_core.records where kind = 'pending' and check_ms <= now_ms
  order by check_ms, id limit max_rows
$$;

create function public.payments_core_subscribers_by_customer(
  provider text,
  merchant_account text,
  customer_id text
) returns setof jsonb
language sql stable security definer set search_path = '' as $$
  select body from payments_core.records
  where kind = 'subscriber'
    and account_provider = provider
    and account_merchant = merchant_account
    and subscriber_customers @> pg_catalog.jsonb_build_array(customer_id)
  order by id
$$;

-- Supabase can grant privileges by default. Plain Postgres may have none of these roles.
do $$
declare
  role_name text;
  functions constant text := 'public.payments_core_due_subscribers(bigint,integer),
    public.payments_core_due_pending(bigint,integer),
    public.payments_core_subscribers_by_customer(text,text,text)';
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
