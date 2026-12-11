-- Enable once. Keeps the existing CRM schedule intact.
create extension if not exists pg_cron;
create extension if not exists pg_net;
create index if not exists focus_due_idx on focus_private.workspaces(due_at) where due_at is not null;

-- Store focus_app_url and focus_cron_secret in Supabase Vault before enabling.
create or replace function focus_private.poll_due()
returns void language plpgsql security invoker set search_path='' as $$
declare app_url text; cron_secret text;
begin
  if not exists(select 1 from focus_private.workspaces where due_at<=now() and expires_at>now() and (lock_until is null or lock_until<now())) then return;end if;
  select decrypted_secret into app_url from vault.decrypted_secrets where name='focus_app_url';
  select decrypted_secret into cron_secret from vault.decrypted_secrets where name='focus_cron_secret';
  if app_url is null or cron_secret is null then raise exception 'Focus scheduler is not configured';end if;
  perform net.http_post(url:=app_url||'/api/cron',headers:=jsonb_build_object('Content-Type','application/json','Authorization','Bearer '||cron_secret),body:='{}'::jsonb,timeout_milliseconds:=10000);
end; $$;
revoke all on function focus_private.poll_due() from public,anon,authenticated;
select cron.schedule('focus-day-agent-due','* * * * *','select focus_private.poll_due();');
