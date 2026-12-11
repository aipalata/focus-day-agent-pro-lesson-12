-- Dedicated Focus objects; does not read or modify CRM tables.
-- Run via Supabase SQL editor. Install backend token hash separately, server-side.
create schema if not exists focus_private;
create table if not exists focus_private.settings (
  id boolean primary key default true check(id), token_hash text not null,
  daily_limit integer not null default 150 check(daily_limit between 1 and 2000)
);
create table if not exists focus_private.workspaces (
  id uuid primary key, snapshot jsonb, lease uuid, lock_until timestamptz,
  due_at timestamptz, expires_at timestamptz not null default now()+interval '7 days'
);
create table if not exists focus_private.usage (
  day date primary key, calls integer not null default 0
);
alter table focus_private.settings enable row level security;
alter table focus_private.workspaces enable row level security;
alter table focus_private.usage enable row level security;
revoke all on all tables in schema focus_private from public,anon,authenticated;

create or replace function focus_private.backend(
  p_action text,p_token text,p_workspace uuid default null,p_lease uuid default null,
  p_state jsonb default null,p_due timestamptz default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare w focus_private.workspaces; n integer;
begin
  if not exists(select 1 from focus_private.settings where id and token_hash=encode(sha256(convert_to(p_token,'UTF8')),'hex')) then
    raise exception 'Access denied' using errcode='42501';
  end if;
  if p_action='reserve' then
    insert into focus_private.usage(day,calls) values(current_date,1)
    on conflict(day) do update set calls=focus_private.usage.calls+1 returning calls into n;
    if n>(select daily_limit from focus_private.settings where id) then raise exception 'Daily model call limit reached';end if;
    return jsonb_build_object('ok',true);
  end if;
  if p_action='due' then
    return coalesce((select jsonb_agg(id) from (select id from focus_private.workspaces where due_at<=now() and expires_at>now() and (lock_until is null or lock_until<now()) order by due_at limit 4) x),'[]'::jsonb);
  end if;
  if p_workspace is null then raise exception 'Workspace required';end if;
  if p_action='read' then
    select * into w from focus_private.workspaces where id=p_workspace and expires_at>now();
    return jsonb_build_object('snapshot',w.snapshot);
  end if;
  if p_action='lock' then
    if p_lease is null then raise exception 'Lease required';end if;
    insert into focus_private.workspaces(id) values(p_workspace) on conflict do nothing;
    select * into w from focus_private.workspaces where id=p_workspace for update;
    if w.lock_until>now() then return jsonb_build_object('busy',true);end if;
    if w.expires_at<=now() then w.snapshot=null;end if;
    update focus_private.workspaces set lease=p_lease,lock_until=now()+interval '330 seconds',snapshot=w.snapshot,expires_at=now()+interval '7 days' where id=p_workspace;
    return jsonb_build_object('snapshot',w.snapshot);
  end if;
  select * into w from focus_private.workspaces where id=p_workspace for update;
  if p_lease is null or w.lease is distinct from p_lease or w.lock_until is null or w.lock_until<now() then raise exception 'Lease expired';end if;
  if p_action in ('commit','checkpoint') then
    if p_state is null or jsonb_typeof(p_state)<>'object' then raise exception 'State required';end if;
    update focus_private.workspaces set snapshot=p_state,due_at=p_due,
      lease=case when p_action='commit' then null else p_lease end,
      lock_until=case when p_action='commit' then null else now()+interval '330 seconds' end where id=p_workspace;
    return jsonb_build_object('ok',true);
  elsif p_action='release' then
    update focus_private.workspaces set lease=null,lock_until=null where id=p_workspace;
    return jsonb_build_object('ok',true);
  end if;
  raise exception 'Unknown action';
end; $$;
revoke all on function focus_private.backend(text,text,uuid,uuid,jsonb,timestamptz) from public;
grant usage on schema focus_private to anon;
grant execute on function focus_private.backend(text,text,uuid,uuid,jsonb,timestamptz) to anon;
-- Invoker wrapper exposes only the token-checked function, never the tables.
create or replace function public.focus_backend(
  p_action text,p_token text,p_workspace uuid default null,p_lease uuid default null,
  p_state jsonb default null,p_due timestamptz default null
) returns jsonb language sql security invoker set search_path='' as $$
  select focus_private.backend(p_action,p_token,p_workspace,p_lease,p_state,p_due);
$$;
revoke all on function public.focus_backend(text,text,uuid,uuid,jsonb,timestamptz) from public;
grant execute on function public.focus_backend(text,text,uuid,uuid,jsonb,timestamptz) to anon;
