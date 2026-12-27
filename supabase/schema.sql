-- =============================================================================
-- MoneyOS — Supabase PostgreSQL Schema, RLS, Storage & Realtime
-- Project: moneyos (separate from X-Clinic)
-- Run in Supabase SQL Editor or via migration on PostgreSQL 15+ / 17.
-- =============================================================================

-- Ensure required extensions exist (pgcrypto in `extensions` schema for gen_random_bytes)
create extension if not exists pgcrypto with schema extensions;

-- -----------------------------------------------------------------------------
-- Utility trigger: keep updated_at fresh
-- -----------------------------------------------------------------------------
create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- -----------------------------------------------------------------------------
-- 1. profiles (auto-populated on auth.users signup)
-- -----------------------------------------------------------------------------
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text not null default '',
  email text,
  avatar_url text,
  currency text not null default 'INR',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

drop trigger if exists trg_profiles_updated_at on public.profiles;
create trigger trg_profiles_updated_at
  before update on public.profiles
  for each row execute function public.set_updated_at();

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_display_name text;
begin
  v_display_name := coalesce(
    nullif(trim(new.raw_user_meta_data ->> 'display_name'), ''),
    nullif(trim(new.raw_user_meta_data ->> 'full_name'), ''),
    nullif(split_part(coalesce(new.email, ''), '@', 1), ''),
    'User'
  );

  insert into public.profiles (id, display_name, email)
  values (new.id, v_display_name, new.email)
  on conflict (id) do update
    set display_name = case
          when public.profiles.display_name = '' then excluded.display_name
          else public.profiles.display_name
        end,
        email = coalesce(excluded.email, public.profiles.email);

  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- -----------------------------------------------------------------------------
-- 2. receipts (metadata for private `receipts` Storage bucket)
-- -----------------------------------------------------------------------------
create table if not exists public.receipts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  storage_path text not null unique,
  file_name text not null check (length(trim(file_name)) > 0),
  mime_type text not null,
  file_size bigint check (file_size is null or file_size >= 0),
  ocr_raw_text text,
  extracted_amount numeric(12,2),
  extracted_date date,
  extracted_merchant text,
  created_at timestamptz not null default now()
);

create index if not exists idx_receipts_user_id on public.receipts(user_id);

-- -----------------------------------------------------------------------------
-- 3. petrol_entries (Me vs Aryan; 'Me' entries sync once to personal_transactions)
-- -----------------------------------------------------------------------------
create table if not exists public.petrol_entries (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  person_name text not null default 'Me' check (length(trim(person_name)) > 0),
  amount numeric(12,2) not null check (amount > 0),
  entry_date date not null default current_date,
  note text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_petrol_entries_user_date on public.petrol_entries(user_id, entry_date desc);

drop trigger if exists trg_petrol_entries_updated_at on public.petrol_entries;
create trigger trg_petrol_entries_updated_at
  before update on public.petrol_entries
  for each row execute function public.set_updated_at();

-- -----------------------------------------------------------------------------
-- 4. personal_transactions (unique petrol_entry_id prevents double-counting)
-- -----------------------------------------------------------------------------
create table if not exists public.personal_transactions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  type text not null check (type in ('income', 'expense')),
  amount numeric(12,2) not null check (amount > 0),
  category text not null check (length(trim(category)) > 0),
  description text not null default '',
  tx_date date not null default current_date,
  receipt_id uuid references public.receipts(id) on delete set null,
  petrol_entry_id uuid unique references public.petrol_entries(id) on delete cascade,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_personal_tx_user_date on public.personal_transactions(user_id, tx_date desc);
create index if not exists idx_personal_tx_user_type on public.personal_transactions(user_id, type);
create index if not exists idx_personal_tx_receipt_id on public.personal_transactions(receipt_id);

drop trigger if exists trg_personal_transactions_updated_at on public.personal_transactions;
create trigger trg_personal_transactions_updated_at
  before update on public.personal_transactions
  for each row execute function public.set_updated_at();

-- Sync petrol_entries for 'Me' -> personal_transactions exactly once
create or replace function public.sync_petrol_entry_to_personal_tx()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_desc text;
begin
  if lower(trim(new.person_name)) = 'me' then
    v_desc := case
      when length(trim(coalesce(new.note, ''))) > 0 then 'Petrol: ' || trim(new.note)
      else 'Petrol (Me)'
    end;

    insert into public.personal_transactions (
      user_id,
      type,
      amount,
      category,
      description,
      tx_date,
      petrol_entry_id
    )
    values (
      new.user_id,
      'expense',
      new.amount,
      'Petrol',
      v_desc,
      new.entry_date,
      new.id
    )
    on conflict (petrol_entry_id) do update
      set amount = excluded.amount,
          description = excluded.description,
          tx_date = excluded.tx_date,
          category = 'Petrol',
          type = 'expense',
          updated_at = now();
  else
    -- If edited from 'Me' to someone else (e.g. 'Aryan'), remove linked personal tx
    delete from public.personal_transactions
    where petrol_entry_id = new.id;
  end if;

  return new;
end;
$$;

drop trigger if exists trg_sync_petrol_to_tx on public.petrol_entries;
create trigger trg_sync_petrol_to_tx
  after insert or update on public.petrol_entries
  for each row execute function public.sync_petrol_entry_to_personal_tx();

-- -----------------------------------------------------------------------------
-- 5. savings_goals & savings_contributions (never counted as income or expense)
-- -----------------------------------------------------------------------------
create table if not exists public.savings_goals (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name text not null check (length(trim(name)) > 0),
  target_amount numeric(12,2) not null check (target_amount > 0),
  target_date date,
  note text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_savings_goals_user_id on public.savings_goals(user_id);

drop trigger if exists trg_savings_goals_updated_at on public.savings_goals;
create trigger trg_savings_goals_updated_at
  before update on public.savings_goals
  for each row execute function public.set_updated_at();

create table if not exists public.savings_contributions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  goal_id uuid not null references public.savings_goals(id) on delete cascade,
  amount numeric(12,2) not null check (amount > 0),
  contribution_date date not null default current_date,
  note text not null default '',
  created_at timestamptz not null default now()
);

create index if not exists idx_savings_contrib_goal_id on public.savings_contributions(goal_id);
create index if not exists idx_savings_contrib_user_date on public.savings_contributions(user_id, contribution_date desc);

-- -----------------------------------------------------------------------------
-- 6. circles, circle_members, circle_invitations
-- -----------------------------------------------------------------------------
create table if not exists public.circles (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) > 0),
  description text not null default '',
  created_by uuid not null default auth.uid() references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_circles_created_by on public.circles(created_by);

drop trigger if exists trg_circles_updated_at on public.circles;
create trigger trg_circles_updated_at
  before update on public.circles
  for each row execute function public.set_updated_at();

create table if not exists public.circle_members (
  id uuid primary key default gen_random_uuid(),
  circle_id uuid not null references public.circles(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null default 'member' check (role in ('owner', 'admin', 'member')),
  joined_at timestamptz not null default now(),
  unique (circle_id, user_id)
);

create index if not exists idx_circle_members_user_id on public.circle_members(user_id);
create index if not exists idx_circle_members_circle_id on public.circle_members(circle_id);

-- Auto-add creator as owner when a circle is created
create or replace function public.handle_new_circle()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.circle_members (circle_id, user_id, role)
  values (new.id, new.created_by, 'owner')
  on conflict (circle_id, user_id) do update set role = 'owner';

  return new;
end;
$$;

drop trigger if exists trg_handle_new_circle on public.circles;
create trigger trg_handle_new_circle
  after insert on public.circles
  for each row execute function public.handle_new_circle();

create table if not exists public.circle_invitations (
  id uuid primary key default gen_random_uuid(),
  circle_id uuid not null references public.circles(id) on delete cascade,
  token text not null unique default encode(extensions.gen_random_bytes(16), 'hex'),
  created_by uuid not null default auth.uid() references auth.users(id) on delete cascade,
  expires_at timestamptz not null default (now() + interval '7 days'),
  max_uses integer not null default 25 check (max_uses > 0),
  uses_count integer not null default 0 check (uses_count >= 0),
  revoked boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists idx_circle_invitations_circle_id on public.circle_invitations(circle_id);
create index if not exists idx_circle_invitations_created_by on public.circle_invitations(created_by);

-- -----------------------------------------------------------------------------
-- 7. circle_expenses, expense_participants, expense_splits, settlements
-- -----------------------------------------------------------------------------
create table if not exists public.circle_expenses (
  id uuid primary key default gen_random_uuid(),
  circle_id uuid not null references public.circles(id) on delete cascade,
  paid_by uuid not null references auth.users(id) on delete restrict,
  created_by uuid not null default auth.uid() references auth.users(id) on delete restrict,
  amount numeric(12,2) not null check (amount > 0),
  description text not null check (length(trim(description)) > 0),
  category text not null default 'Other' check (length(trim(category)) > 0),
  split_method text not null default 'equal' check (split_method in ('equal', 'custom', 'percentage')),
  expense_date date not null default current_date,
  receipt_id uuid references public.receipts(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_circle_expenses_circle_date on public.circle_expenses(circle_id, expense_date desc);
create index if not exists idx_circle_expenses_paid_by on public.circle_expenses(paid_by);
create index if not exists idx_circle_expenses_created_by on public.circle_expenses(created_by);
create index if not exists idx_circle_expenses_receipt_id on public.circle_expenses(receipt_id);

drop trigger if exists trg_circle_expenses_updated_at on public.circle_expenses;
create trigger trg_circle_expenses_updated_at
  before update on public.circle_expenses
  for each row execute function public.set_updated_at();

create table if not exists public.expense_participants (
  id uuid primary key default gen_random_uuid(),
  expense_id uuid not null references public.circle_expenses(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  unique (expense_id, user_id)
);

create index if not exists idx_expense_participants_user_id on public.expense_participants(user_id);

create table if not exists public.expense_splits (
  id uuid primary key default gen_random_uuid(),
  expense_id uuid not null references public.circle_expenses(id) on delete cascade,
  circle_id uuid not null references public.circles(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  share_amount numeric(12,2) not null check (share_amount >= 0),
  share_percentage numeric(6,2) check (share_percentage is null or (share_percentage >= 0 and share_percentage <= 100)),
  created_at timestamptz not null default now(),
  unique (expense_id, user_id)
);

create index if not exists idx_expense_splits_circle_id on public.expense_splits(circle_id);
create index if not exists idx_expense_splits_user_id on public.expense_splits(user_id);

create table if not exists public.settlements (
  id uuid primary key default gen_random_uuid(),
  circle_id uuid not null references public.circles(id) on delete cascade,
  from_user_id uuid not null references auth.users(id) on delete cascade,
  to_user_id uuid not null references auth.users(id) on delete cascade,
  amount numeric(12,2) not null check (amount > 0),
  note text not null default '',
  settled_at timestamptz not null default now(),
  created_by uuid not null default auth.uid() references auth.users(id) on delete restrict,
  check (from_user_id <> to_user_id)
);

create index if not exists idx_settlements_circle_date on public.settlements(circle_id, settled_at desc);
create index if not exists idx_settlements_from_user on public.settlements(from_user_id);
create index if not exists idx_settlements_to_user on public.settlements(to_user_id);
create index if not exists idx_settlements_created_by on public.settlements(created_by);

-- -----------------------------------------------------------------------------
-- SECURITY DEFINER helper functions (prevent RLS recursion)
-- -----------------------------------------------------------------------------
create or replace function public.is_circle_member(_circle_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.circle_members cm
    where cm.circle_id = _circle_id
      and cm.user_id = (select auth.uid())
  );
$$;

create or replace function public.is_circle_admin(_circle_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.circle_members cm
    where cm.circle_id = _circle_id
      and cm.user_id = (select auth.uid())
      and cm.role in ('owner', 'admin')
  );
$$;

create or replace function public.is_circle_owner(_circle_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.circle_members cm
    where cm.circle_id = _circle_id
      and cm.user_id = (select auth.uid())
      and cm.role = 'owner'
  );
$$;

create or replace function public.shares_circle_with(_other_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.circle_members me
    join public.circle_members other
      on other.circle_id = me.circle_id
    where me.user_id = (select auth.uid())
      and other.user_id = _other_user_id
  );
$$;

create or replace function public.is_expense_circle_member(_expense_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.circle_expenses e
    join public.circle_members cm
      on cm.circle_id = e.circle_id
    where e.id = _expense_id
      and cm.user_id = (select auth.uid())
  );
$$;

create or replace function public.can_manage_circle_expense(_expense_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.circle_expenses e
    where e.id = _expense_id
      and (
        e.created_by = (select auth.uid())
        or public.is_circle_admin(e.circle_id)
      )
  );
$$;

-- -----------------------------------------------------------------------------
-- Invitation RPCs: preview_circle_invite & atomic join_circle_by_token
-- -----------------------------------------------------------------------------
create or replace function public.preview_circle_invite(_token text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_inv record;
  v_member_count integer;
  v_already_member boolean;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  select
    ci.id,
    ci.circle_id,
    ci.expires_at,
    ci.max_uses,
    ci.uses_count,
    ci.revoked,
    c.name as circle_name,
    c.description as circle_description
  into v_inv
  from public.circle_invitations ci
  join public.circles c on c.id = ci.circle_id
  where ci.token = trim(coalesce(_token, ''));

  if not found then
    return jsonb_build_object(
      'valid', false,
      'reason', 'Invitation link not found.'
    );
  end if;

  select exists (
    select 1 from public.circle_members
    where circle_id = v_inv.circle_id and user_id = v_uid
  ) into v_already_member;

  select count(*)::integer into v_member_count
  from public.circle_members
  where circle_id = v_inv.circle_id;

  if v_already_member then
    return jsonb_build_object(
      'valid', true,
      'already_member', true,
      'circle_id', v_inv.circle_id,
      'circle_name', v_inv.circle_name,
      'circle_description', v_inv.circle_description,
      'member_count', v_member_count,
      'expires_at', v_inv.expires_at
    );
  end if;

  if v_inv.revoked then
    return jsonb_build_object('valid', false, 'reason', 'This invitation link has been revoked.');
  end if;

  if v_inv.expires_at <= now() then
    return jsonb_build_object('valid', false, 'reason', 'This invitation link has expired.');
  end if;

  if v_inv.uses_count >= v_inv.max_uses then
    return jsonb_build_object('valid', false, 'reason', 'This invitation link has reached its maximum uses.');
  end if;

  return jsonb_build_object(
    'valid', true,
    'already_member', false,
    'circle_id', v_inv.circle_id,
    'circle_name', v_inv.circle_name,
    'circle_description', v_inv.circle_description,
    'member_count', v_member_count,
    'expires_at', v_inv.expires_at
  );
end;
$$;

create or replace function public.join_circle_by_token(_token text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_inv record;
  v_circle_name text;
  v_already_member boolean;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  -- Lock the invitation row for atomic validation + uses_count increment
  select ci.*
  into v_inv
  from public.circle_invitations ci
  where ci.token = trim(coalesce(_token, ''))
  for update;

  if not found then
    return jsonb_build_object('joined', false, 'reason', 'Invitation link not found.');
  end if;

  select name into v_circle_name
  from public.circles
  where id = v_inv.circle_id;

  select exists (
    select 1 from public.circle_members
    where circle_id = v_inv.circle_id and user_id = v_uid
  ) into v_already_member;

  if v_already_member then
    return jsonb_build_object(
      'joined', true,
      'already_member', true,
      'circle_id', v_inv.circle_id,
      'circle_name', v_circle_name
    );
  end if;

  if v_inv.revoked then
    return jsonb_build_object('joined', false, 'reason', 'This invitation link has been revoked.');
  end if;

  if v_inv.expires_at <= now() then
    return jsonb_build_object('joined', false, 'reason', 'This invitation link has expired.');
  end if;

  if v_inv.uses_count >= v_inv.max_uses then
    return jsonb_build_object('joined', false, 'reason', 'This invitation link has reached its maximum uses.');
  end if;

  insert into public.circle_members (circle_id, user_id, role)
  values (v_inv.circle_id, v_uid, 'member')
  on conflict (circle_id, user_id) do nothing;

  update public.circle_invitations
  set uses_count = uses_count + 1
  where id = v_inv.id;

  return jsonb_build_object(
    'joined', true,
    'already_member', false,
    'circle_id', v_inv.circle_id,
    'circle_name', v_circle_name
  );
end;
$$;

-- Restrict helper & RPC execution to authenticated users only
revoke all on function public.is_circle_member(uuid) from public, anon;
revoke all on function public.is_circle_admin(uuid) from public, anon;
revoke all on function public.is_circle_owner(uuid) from public, anon;
revoke all on function public.shares_circle_with(uuid) from public, anon;
revoke all on function public.is_expense_circle_member(uuid) from public, anon;
revoke all on function public.can_manage_circle_expense(uuid) from public, anon;
revoke all on function public.preview_circle_invite(text) from public, anon;
revoke all on function public.join_circle_by_token(text) from public, anon;
revoke all on function public.handle_new_user() from public, anon, authenticated;
revoke all on function public.handle_new_circle() from public, anon, authenticated;
revoke all on function public.sync_petrol_entry_to_personal_tx() from public, anon, authenticated;

grant execute on function public.is_circle_member(uuid) to authenticated;
grant execute on function public.is_circle_admin(uuid) to authenticated;
grant execute on function public.is_circle_owner(uuid) to authenticated;
grant execute on function public.shares_circle_with(uuid) to authenticated;
grant execute on function public.is_expense_circle_member(uuid) to authenticated;
grant execute on function public.can_manage_circle_expense(uuid) to authenticated;
grant execute on function public.preview_circle_invite(text) to authenticated;
grant execute on function public.join_circle_by_token(text) to authenticated;

-- -----------------------------------------------------------------------------
-- Row Level Security (RLS) on every public table
-- -----------------------------------------------------------------------------
alter table public.profiles enable row level security;
alter table public.receipts enable row level security;
alter table public.petrol_entries enable row level security;
alter table public.personal_transactions enable row level security;
alter table public.savings_goals enable row level security;
alter table public.savings_contributions enable row level security;
alter table public.circles enable row level security;
alter table public.circle_members enable row level security;
alter table public.circle_invitations enable row level security;
alter table public.circle_expenses enable row level security;
alter table public.expense_participants enable row level security;
alter table public.expense_splits enable row level security;
alter table public.settlements enable row level security;

-- Explicit table grants (defence in depth alongside RLS)
grant usage on schema public to authenticated;
grant select, insert, update, delete on
  public.profiles,
  public.receipts,
  public.petrol_entries,
  public.personal_transactions,
  public.savings_goals,
  public.savings_contributions,
  public.circles,
  public.circle_members,
  public.circle_invitations,
  public.circle_expenses,
  public.expense_participants,
  public.expense_splits,
  public.settlements
to authenticated;

revoke all on
  public.profiles,
  public.receipts,
  public.petrol_entries,
  public.personal_transactions,
  public.savings_goals,
  public.savings_contributions,
  public.circles,
  public.circle_members,
  public.circle_invitations,
  public.circle_expenses,
  public.expense_participants,
  public.expense_splits,
  public.settlements
from anon;

-- profiles
drop policy if exists "profiles_select_self_or_circle" on public.profiles;
create policy "profiles_select_self_or_circle" on public.profiles
  for select to authenticated
  using (id = (select auth.uid()) or public.shares_circle_with(id));

drop policy if exists "profiles_insert_own" on public.profiles;
create policy "profiles_insert_own" on public.profiles
  for insert to authenticated
  with check (id = (select auth.uid()));

drop policy if exists "profiles_update_own" on public.profiles;
create policy "profiles_update_own" on public.profiles
  for update to authenticated
  using (id = (select auth.uid()))
  with check (id = (select auth.uid()));

-- receipts (strictly owner-only)
drop policy if exists "receipts_select_own" on public.receipts;
create policy "receipts_select_own" on public.receipts
  for select to authenticated
  using (user_id = (select auth.uid()));

drop policy if exists "receipts_insert_own" on public.receipts;
create policy "receipts_insert_own" on public.receipts
  for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and storage_path like ((select auth.uid())::text || '/%')
  );

drop policy if exists "receipts_update_own" on public.receipts;
create policy "receipts_update_own" on public.receipts
  for update to authenticated
  using (user_id = (select auth.uid()))
  with check (
    user_id = (select auth.uid())
    and storage_path like ((select auth.uid())::text || '/%')
  );

drop policy if exists "receipts_delete_own" on public.receipts;
create policy "receipts_delete_own" on public.receipts
  for delete to authenticated
  using (user_id = (select auth.uid()));

-- petrol_entries (strictly owner-only)
drop policy if exists "petrol_select_own" on public.petrol_entries;
create policy "petrol_select_own" on public.petrol_entries
  for select to authenticated
  using (user_id = (select auth.uid()));

drop policy if exists "petrol_insert_own" on public.petrol_entries;
create policy "petrol_insert_own" on public.petrol_entries
  for insert to authenticated
  with check (user_id = (select auth.uid()));

drop policy if exists "petrol_update_own" on public.petrol_entries;
create policy "petrol_update_own" on public.petrol_entries
  for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

drop policy if exists "petrol_delete_own" on public.petrol_entries;
create policy "petrol_delete_own" on public.petrol_entries
  for delete to authenticated
  using (user_id = (select auth.uid()));

-- personal_transactions (strictly owner-only)
drop policy if exists "personal_tx_select_own" on public.personal_transactions;
create policy "personal_tx_select_own" on public.personal_transactions
  for select to authenticated
  using (user_id = (select auth.uid()));

drop policy if exists "personal_tx_insert_own" on public.personal_transactions;
create policy "personal_tx_insert_own" on public.personal_transactions
  for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and (
      receipt_id is null
      or exists (
        select 1 from public.receipts r
        where r.id = receipt_id and r.user_id = (select auth.uid())
      )
    )
  );

drop policy if exists "personal_tx_update_own" on public.personal_transactions;
create policy "personal_tx_update_own" on public.personal_transactions
  for update to authenticated
  using (user_id = (select auth.uid()))
  with check (
    user_id = (select auth.uid())
    and (
      receipt_id is null
      or exists (
        select 1 from public.receipts r
        where r.id = receipt_id and r.user_id = (select auth.uid())
      )
    )
  );

drop policy if exists "personal_tx_delete_own" on public.personal_transactions;
create policy "personal_tx_delete_own" on public.personal_transactions
  for delete to authenticated
  using (user_id = (select auth.uid()));

-- savings_goals (strictly owner-only)
drop policy if exists "savings_goals_select_own" on public.savings_goals;
create policy "savings_goals_select_own" on public.savings_goals
  for select to authenticated
  using (user_id = (select auth.uid()));

drop policy if exists "savings_goals_insert_own" on public.savings_goals;
create policy "savings_goals_insert_own" on public.savings_goals
  for insert to authenticated
  with check (user_id = (select auth.uid()));

drop policy if exists "savings_goals_update_own" on public.savings_goals;
create policy "savings_goals_update_own" on public.savings_goals
  for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

drop policy if exists "savings_goals_delete_own" on public.savings_goals;
create policy "savings_goals_delete_own" on public.savings_goals
  for delete to authenticated
  using (user_id = (select auth.uid()));

-- savings_contributions (strictly owner-only + goal ownership check)
drop policy if exists "savings_contrib_select_own" on public.savings_contributions;
create policy "savings_contrib_select_own" on public.savings_contributions
  for select to authenticated
  using (user_id = (select auth.uid()));

drop policy if exists "savings_contrib_insert_own" on public.savings_contributions;
create policy "savings_contrib_insert_own" on public.savings_contributions
  for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.savings_goals g
      where g.id = goal_id and g.user_id = (select auth.uid())
    )
  );

drop policy if exists "savings_contrib_update_own" on public.savings_contributions;
create policy "savings_contrib_update_own" on public.savings_contributions
  for update to authenticated
  using (user_id = (select auth.uid()))
  with check (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.savings_goals g
      where g.id = goal_id and g.user_id = (select auth.uid())
    )
  );

drop policy if exists "savings_contrib_delete_own" on public.savings_contributions;
create policy "savings_contrib_delete_own" on public.savings_contributions
  for delete to authenticated
  using (user_id = (select auth.uid()));

-- circles
-- Include created_by check so INSERT ... RETURNING works cleanly before AFTER trigger commits visibility
drop policy if exists "circles_select_member" on public.circles;
create policy "circles_select_member" on public.circles
  for select to authenticated
  using (
    created_by = (select auth.uid())
    or public.is_circle_member(id)
  );

drop policy if exists "circles_insert_own" on public.circles;
create policy "circles_insert_own" on public.circles
  for insert to authenticated
  with check (created_by = (select auth.uid()));

drop policy if exists "circles_update_admin" on public.circles;
create policy "circles_update_admin" on public.circles
  for update to authenticated
  using (public.is_circle_admin(id))
  with check (public.is_circle_admin(id));

drop policy if exists "circles_delete_owner" on public.circles;
create policy "circles_delete_owner" on public.circles
  for delete to authenticated
  using (public.is_circle_owner(id));

-- circle_members (direct inserts restricted to trigger / join_circle_by_token RPC)
drop policy if exists "circle_members_select_member" on public.circle_members;
create policy "circle_members_select_member" on public.circle_members
  for select to authenticated
  using (public.is_circle_member(circle_id));

drop policy if exists "circle_members_update_owner" on public.circle_members;
create policy "circle_members_update_owner" on public.circle_members
  for update to authenticated
  using (public.is_circle_owner(circle_id) and role <> 'owner')
  with check (public.is_circle_owner(circle_id) and role in ('admin', 'member'));

drop policy if exists "circle_members_delete_admin_or_self" on public.circle_members;
create policy "circle_members_delete_admin_or_self" on public.circle_members
  for delete to authenticated
  using (
    role <> 'owner'
    and (
      user_id = (select auth.uid())
      or public.is_circle_admin(circle_id)
    )
  );

-- circle_invitations (admins only; invitees preview/join via SECURITY DEFINER RPCs)
drop policy if exists "circle_invites_select_admin" on public.circle_invitations;
create policy "circle_invites_select_admin" on public.circle_invitations
  for select to authenticated
  using (public.is_circle_admin(circle_id));

drop policy if exists "circle_invites_insert_admin" on public.circle_invitations;
create policy "circle_invites_insert_admin" on public.circle_invitations
  for insert to authenticated
  with check (
    public.is_circle_admin(circle_id)
    and created_by = (select auth.uid())
  );

drop policy if exists "circle_invites_update_admin" on public.circle_invitations;
create policy "circle_invites_update_admin" on public.circle_invitations
  for update to authenticated
  using (public.is_circle_admin(circle_id))
  with check (public.is_circle_admin(circle_id));

drop policy if exists "circle_invites_delete_admin" on public.circle_invitations;
create policy "circle_invites_delete_admin" on public.circle_invitations
  for delete to authenticated
  using (public.is_circle_admin(circle_id));

-- circle_expenses
drop policy if exists "circle_expenses_select_member" on public.circle_expenses;
create policy "circle_expenses_select_member" on public.circle_expenses
  for select to authenticated
  using (public.is_circle_member(circle_id));

drop policy if exists "circle_expenses_insert_member" on public.circle_expenses;
create policy "circle_expenses_insert_member" on public.circle_expenses
  for insert to authenticated
  with check (
    public.is_circle_member(circle_id)
    and created_by = (select auth.uid())
  );

drop policy if exists "circle_expenses_update_creator_or_admin" on public.circle_expenses;
create policy "circle_expenses_update_creator_or_admin" on public.circle_expenses
  for update to authenticated
  using (
    created_by = (select auth.uid())
    or public.is_circle_admin(circle_id)
  )
  with check (public.is_circle_member(circle_id));

drop policy if exists "circle_expenses_delete_creator_or_admin" on public.circle_expenses;
create policy "circle_expenses_delete_creator_or_admin" on public.circle_expenses
  for delete to authenticated
  using (
    created_by = (select auth.uid())
    or public.is_circle_admin(circle_id)
  );

-- expense_participants
drop policy if exists "expense_participants_select_member" on public.expense_participants;
create policy "expense_participants_select_member" on public.expense_participants
  for select to authenticated
  using (public.is_expense_circle_member(expense_id));

drop policy if exists "expense_participants_insert_member" on public.expense_participants;
create policy "expense_participants_insert_member" on public.expense_participants
  for insert to authenticated
  with check (public.is_expense_circle_member(expense_id));

drop policy if exists "expense_participants_update_manager" on public.expense_participants;
create policy "expense_participants_update_manager" on public.expense_participants
  for update to authenticated
  using (public.can_manage_circle_expense(expense_id))
  with check (public.is_expense_circle_member(expense_id));

drop policy if exists "expense_participants_delete_manager" on public.expense_participants;
create policy "expense_participants_delete_manager" on public.expense_participants
  for delete to authenticated
  using (public.can_manage_circle_expense(expense_id));

-- expense_splits
drop policy if exists "expense_splits_select_member" on public.expense_splits;
create policy "expense_splits_select_member" on public.expense_splits
  for select to authenticated
  using (public.is_circle_member(circle_id));

drop policy if exists "expense_splits_insert_member" on public.expense_splits;
create policy "expense_splits_insert_member" on public.expense_splits
  for insert to authenticated
  with check (
    public.is_circle_member(circle_id)
    and public.is_expense_circle_member(expense_id)
  );

drop policy if exists "expense_splits_update_manager" on public.expense_splits;
create policy "expense_splits_update_manager" on public.expense_splits
  for update to authenticated
  using (public.can_manage_circle_expense(expense_id))
  with check (public.is_circle_member(circle_id));

drop policy if exists "expense_splits_delete_manager" on public.expense_splits;
create policy "expense_splits_delete_manager" on public.expense_splits
  for delete to authenticated
  using (public.can_manage_circle_expense(expense_id));

-- settlements
drop policy if exists "settlements_select_member" on public.settlements;
create policy "settlements_select_member" on public.settlements
  for select to authenticated
  using (public.is_circle_member(circle_id));

drop policy if exists "settlements_insert_member" on public.settlements;
create policy "settlements_insert_member" on public.settlements
  for insert to authenticated
  with check (
    public.is_circle_member(circle_id)
    and created_by = (select auth.uid())
  );

drop policy if exists "settlements_delete_creator_or_admin" on public.settlements;
create policy "settlements_delete_creator_or_admin" on public.settlements
  for delete to authenticated
  using (
    created_by = (select auth.uid())
    or public.is_circle_admin(circle_id)
  );

-- -----------------------------------------------------------------------------
-- Private Storage Bucket: `receipts` (owner-only folder prefix: auth.uid()/)
-- -----------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'receipts',
  'receipts',
  false,
  10485760,
  array['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'application/pdf']
)
on conflict (id) do update
  set public = false,
      file_size_limit = 10485760;

drop policy if exists "receipts_storage_select_own" on storage.objects;
create policy "receipts_storage_select_own" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'receipts'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

drop policy if exists "receipts_storage_insert_own" on storage.objects;
create policy "receipts_storage_insert_own" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'receipts'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

drop policy if exists "receipts_storage_update_own" on storage.objects;
create policy "receipts_storage_update_own" on storage.objects
  for update to authenticated
  using (
    bucket_id = 'receipts'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  )
  with check (
    bucket_id = 'receipts'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

drop policy if exists "receipts_storage_delete_own" on storage.objects;
create policy "receipts_storage_delete_own" on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'receipts'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

-- -----------------------------------------------------------------------------
-- Supabase Realtime publications
-- -----------------------------------------------------------------------------
do $$
declare
  tbl text;
begin
  foreach tbl in array array['circle_expenses', 'expense_splits', 'settlements', 'circle_members'] loop
    if not exists (
      select 1
      from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = tbl
    ) then
      execute format('alter publication supabase_realtime add table public.%I', tbl);
    end if;
  end loop;
end;
$$;
