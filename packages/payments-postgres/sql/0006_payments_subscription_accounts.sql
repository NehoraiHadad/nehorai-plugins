-- A subscriber may hold subscriptions on several provider accounts. Match the customer and the
-- account of the same subscription. An older subscription names no account: it is the subscriber's own.
-- "create or replace" keeps the grants of 0002.
create or replace function public.payments_core_subscribers_by_customer(
  provider text,
  merchant_account text,
  customer_id text
) returns setof jsonb
language sql stable security definer set search_path = '' as $$
  select body from payments_core.records
  where kind = 'subscriber'
    and subscriber_customers @> pg_catalog.jsonb_build_array(customer_id)
    and exists (
      select from pg_catalog.jsonb_array_elements(body -> 'subscriptions') as sub
      where sub ->> 'customerId' = customer_id
        and coalesce(sub #>> '{account,provider}', account_provider) = provider
        and coalesce(sub #>> '{account,merchantAccount}', account_merchant) = merchant_account
    )
  order by id
$$;
