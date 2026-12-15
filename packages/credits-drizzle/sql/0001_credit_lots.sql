-- Run once, in one transaction, after the credits V2 migration.
create table public.credit_lot_ledgers (
  user_id uuid primary key references public.credit_balances(user_id) on delete cascade,
  state jsonb not null
);

create table public.credit_lots (
  user_id uuid not null references public.credit_balances(user_id) on delete cascade,
  lot_id text not null,
  payment_ref text unique,
  grant_key text,
  unique (user_id, grant_key),
  header jsonb not null,
  primary key (user_id, lot_id)
);

create table public.credit_lot_events (
  user_id uuid not null references public.credit_balances(user_id) on delete cascade,
  event_key text not null,
  event jsonb not null,
  primary key (user_id, event_key)
);

create table public.credit_lot_draws (
  reservation_id uuid primary key,
  details jsonb not null
);

alter table public.credit_lot_ledgers enable row level security;
alter table public.credit_lots enable row level security;
alter table public.credit_lot_events enable row level security;
alter table public.credit_lot_draws enable row level security;

-- Supabase can grant privileges on new public tables by default.
do $$
declare
  tables constant text := 'public.credit_lot_ledgers, public.credit_lots, public.credit_lot_events, public.credit_lot_draws';
  role_name text;
begin
  execute 'revoke all on ' || tables || ' from public';
  for role_name in select rolname from pg_roles where rolname in ('anon', 'authenticated')
  loop
    execute format('revoke all on %s from %I', tables, role_name);
  end loop;
end
$$;
