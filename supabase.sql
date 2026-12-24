create table if not exists t_app(id uuid primary key references auth.users on delete cascade, name text, role text not null default 'client' check (role in ('client','coach')), code text unique not null default substr(md5(gen_random_uuid()::text),1,8), coach_id uuid references t_app(id), note text, data jsonb not null default '{}');
alter table t_app enable row level security;
revoke all on t_app from anon, authenticated;
grant select, insert(id,name,role), update(data) on t_app to authenticated;
drop policy if exists a_read on t_app; drop policy if exists a_add on t_app; drop policy if exists a_save on t_app;
create policy a_read on t_app for select using (id=auth.uid() or coach_id=auth.uid());
create policy a_add on t_app for insert with check (id=auth.uid());
create policy a_save on t_app for update using (id=auth.uid()) with check (id=auth.uid());
create or replace function t_link(c text) returns boolean language plpgsql security definer set search_path=public as $$
declare k uuid; begin
  select id into k from t_app where code=lower(trim(c)) and role='coach' and id<>auth.uid();
  if k is null then return false; end if;
  update t_app set coach_id=k, note=null where id=auth.uid(); return found; end $$;
create or replace function t_note(c uuid, n text) returns void language sql security definer set search_path=public as $$ update t_app set note=left(n,500) where id=c and coach_id=auth.uid() $$;

-- private progress photos: client manages own folder, their coach can view
insert into storage.buckets(id,name,public) values('progress','progress',false) on conflict do nothing;
drop policy if exists ph_own on storage.objects; drop policy if exists ph_coach on storage.objects;
create policy ph_own on storage.objects for all to authenticated using (bucket_id='progress' and (storage.foldername(name))[1]=auth.uid()::text) with check (bucket_id='progress' and (storage.foldername(name))[1]=auth.uid()::text);
create policy ph_coach on storage.objects for select to authenticated using (bucket_id='progress' and exists(select 1 from public.t_app a where a.id::text=(storage.foldername(objects.name))[1] and a.coach_id=auth.uid()));

-- safety net: keep the last saved copy of each user's data for every day
create table if not exists t_backup(user_id uuid references t_app(id) on delete cascade, day date default current_date, data jsonb not null, primary key(user_id,day));
alter table t_backup enable row level security;
revoke all on t_backup from anon, authenticated;
create or replace function t_keep() returns trigger language plpgsql security definer set search_path=public as $$ begin
  insert into t_backup(user_id,data) values(new.id,new.data) on conflict(user_id,day) do update set data=excluded.data; return new; end $$;
drop trigger if exists t_keep on t_app;
create trigger t_keep after update of data on t_app for each row execute function t_keep();
