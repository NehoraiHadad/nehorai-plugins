-- Renewals found for a customer whose decision is still open. The worker reads them before it
-- ends a subscription for non-payment.
create index undecided_pending on payments_core.records (account_provider, account_merchant, (body ->> 'customerId'))
  where kind = 'pending' and check_ms is not null;

create function public.payments_core_undecided_pending(
  provider text,
  merchant_account text,
  customer_id text
) returns setof jsonb
language sql stable security definer set search_path = '' as $$
  select body from payments_core.records
  where kind = 'pending'
    and check_ms is not null
    and account_provider = provider
    and account_merchant = merchant_account
    and body ->> 'customerId' = customer_id
  order by id
$$;

-- Supabase can grant privileges by default. Plain Postgres may have none of these roles.
do $$
declare
  role_name text;
  functions constant text := 'public.payments_core_undecided_pending(text,text,text)';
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
