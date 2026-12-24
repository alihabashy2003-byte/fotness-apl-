-- Run AFTER supabase.sql, in the TEST project first. Old t_app.data is left untouched.
begin;
alter table t_app add column if not exists profile jsonb;
alter table t_app drop constraint if exists t_app_coach_id_fkey;
alter table t_app add constraint t_app_coach_id_fkey foreign key(coach_id) references t_app(id) on delete set null;
-- nobody can sign up as a coach
drop policy if exists a_add on t_app;
create policy a_add on t_app for insert with check (id=auth.uid() and role='client');
revoke update(data) on t_app from authenticated;
grant update(profile) on t_app to authenticated;

create table if not exists food_logs(id uuid primary key default gen_random_uuid(), user_id uuid not null references t_app(id) on delete cascade, day date not null, item jsonb not null, created_at timestamptz not null default now());
create table if not exists daily_checks(user_id uuid not null references t_app(id) on delete cascade, day date not null, steps numeric, water numeric, weight numeric, primary key(user_id,day));
create table if not exists workout_sets(id uuid primary key default gen_random_uuid(), user_id uuid not null references t_app(id) on delete cascade, day date not null, exercise text not null, kg numeric, reps numeric, pr int default 0, created_at timestamptz not null default now());

do $$ declare t text; begin
  foreach t in array array['food_logs','daily_checks','workout_sets'] loop
    execute format('alter table %I enable row level security', t);
    execute format('revoke all on %I from anon, authenticated', t);
    execute format('grant select,insert,update,delete on %I to authenticated', t);
    execute format('drop policy if exists own on %I', t);
    execute format('drop policy if exists coach on %I', t);
    execute format('create policy own on %I for all to authenticated using (user_id=auth.uid()) with check (user_id=auth.uid())', t);
    execute format('create policy coach on %I for select to authenticated using (exists(select 1 from public.t_app a where a.id=user_id and a.coach_id=auth.uid()))', t);
  end loop;
end $$;

create index if not exists t_app_coach on t_app(coach_id);
-- copy old data once per user; each user is marked only when the whole transaction succeeds
alter table t_app add column if not exists migrated_at timestamptz;
create temp table todo on commit drop as select id, data from t_app where migrated_at is null for update;
-- copy existing data (skips users already copied)
update t_app set profile=data->'p' where profile is null and jsonb_typeof(data->'p')='object';
insert into daily_checks
  select a.id, e.key::date, nullif(e.value->>'st','')::numeric, nullif(e.value->>'wa','')::numeric, nullif(e.value->>'w','')::numeric
  from todo a, jsonb_each(coalesce(a.data->'log','{}')) e on conflict do nothing;
insert into food_logs(user_id,day,item,created_at)
  select a.id, e.key::date, f.v, now()+f.n*interval '1 ms'
  from todo a, jsonb_each(coalesce(a.data->'log','{}')) e, jsonb_array_elements(coalesce(e.value->'f','[]')) with ordinality f(v,n);
insert into workout_sets(user_id,day,exercise,kg,reps,pr,created_at)
  select a.id, d.key::date, x.key, (s.v->>0)::numeric, (s.v->>1)::numeric, coalesce((s.v->>2)::int,0), now()+s.n*interval '1 ms'
  from todo a, jsonb_each(coalesce(a.data->'tr','{}')) x, jsonb_each(x.value) d, jsonb_array_elements(d.value) with ordinality s(v,n);
update t_app set migrated_at=now() where id in (select id from todo);
commit;
