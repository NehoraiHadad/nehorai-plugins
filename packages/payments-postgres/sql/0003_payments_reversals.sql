create index due_reversals on payments_core.records (check_ms, id)
  where kind = 'reversal' and check_ms is not null;
create index reversals_for_payment on payments_core.records ((body ->> 'paymentKey'))
  where kind = 'reversal';

create function public.payments_core_due_reversals(now_ms bigint, max_rows integer) returns setof jsonb
language sql stable security definer set search_path = '' as $$
  select body from payments_core.records where kind = 'reversal' and check_ms <= now_ms
  order by check_ms, id limit max_rows
$$;

create function public.payments_core_reversals_for_payment(payment_key text) returns setof jsonb
language sql stable security definer set search_path = '' as $$
  select body from payments_core.records where kind = 'reversal' and body ->> 'paymentKey' = payment_key
$$;

do $$
declare
  role_name text;
  functions constant text := 'public.payments_core_due_reversals(bigint,integer),
    public.payments_core_reversals_for_payment(text)';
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
