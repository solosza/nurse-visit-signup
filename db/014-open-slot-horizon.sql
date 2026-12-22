-- 014-open-slot-horizon.sql  (backlog 483)
--
-- Problem: a slot added in the app (add_template_slot, db/011) is open-ended in the
-- template (active_to null) but only got visits for a fixed 90 days (p_to default
-- current_date + 90). Nothing extended it afterwards, so the slots added on
-- 2026-10-21 stopped on 2027-01-19 and late January showed 1 visit a day.
--
-- Fix, two parts:
--   1. add_template_slot fills to the day table's horizon (its latest visit date), or
--      90 days, whichever is later. A new slot then runs as far as the rest of the
--      schedule instead of stopping short of it.
--   2. top_up_visits(target_table, p_through) extends every open template slot from
--      the day after ITS OWN last generated visit up to p_through. It starts after each
--      slot's last day, so a day an editor deleted inside the range already covered is
--      not brought back (generate_visits over an old range would bring it back).
--      Additive only: ON CONFLICT DO NOTHING; claimed visits are never touched.
--
-- Run top_up_visits monthly (by hand, or with the optional pg_cron job at the bottom,
-- which is commented out: scheduling is the owner's call).
--
-- SAFETY: the target table is allowlisted ('visits' -> visit_template,
-- 'visits_dev' -> visit_template_dev) and reaches SQL only through format(%I).
-- Dates go in through USING. Range guard: at most 366 days per slot per call.
-- This repo is public: no names in this file.
--
-- Safe to re-run: CREATE OR REPLACE and idempotent grants.

begin;

-- 1. add_template_slot: same signature as db/011 (the page passes no p_to), only the
--    default of p_to changes, from (current_date + 90) to null = "the horizon".
create or replace function public.add_template_slot(
  target_table text, p_section text, p_order integer, p_time text,
  p_patient text default null, p_location text default null, p_task text default null,
  p_weekday smallint default null, p_from date default current_date,
  p_to date default null
) returns json language plpgsql as $fn$
declare tmpl text; new_id uuid; added_count integer; horizon date;
begin
  if target_table = 'visits' then tmpl := 'visit_template';
  elsif target_table = 'visits_dev' then tmpl := 'visit_template_dev';
  else raise exception 'add_template_slot: target_table % is not allowed', target_table; end if;

  if p_to is null then
    execute format('select max(visit_date) from public.%I', target_table) into horizon;
    p_to := greatest(p_from + 90, coalesce(horizon, p_from + 90));
  end if;
  if p_to < p_from then raise exception 'add_template_slot: p_to before p_from'; end if;
  if (p_to - p_from) > 366 then raise exception 'add_template_slot: range exceeds 366 days'; end if;

  execute format('insert into public.%I (weekday, section, sort_order, time_label, patient_name, location, task, active_from, active_to)
                    values ($1,$2,$3,$4,$5,$6,$7,$8,null) returning id', tmpl)
    into new_id using p_weekday, p_section, p_order, p_time, p_patient, p_location, p_task, p_from;

  execute format($q$
    insert into public.%I (visit_date, section, sort_order, time_label, patient_name, location, task, claimed_by, claimed_at)
    select d.day::date, $2, $3, $4, $5, $6, $7, null, null
    from   generate_series($8::timestamp, $9::timestamp, interval '1 day') as d(day)
    where  ($1 is null or $1 = extract(dow from d.day)::smallint)
    on conflict (visit_date, sort_order) do nothing
  $q$, target_table)
    using p_weekday, p_section, p_order, p_time, p_patient, p_location, p_task, p_from, p_to;
  get diagnostics added_count = row_count;
  return json_build_object('template_id', new_id, 'days_added', added_count, 'filled_to', p_to);
end; $fn$;

-- 2. top_up_visits: extend every template slot of the target from the day after its
--    own last visit (or its active_from, or p_from, whichever is latest) to p_through,
--    within its active_to. Returns the number of visits added.
create or replace function public.top_up_visits(
  target_table text,
  p_through date,
  p_from date default current_date
) returns integer language plpgsql as $fn$
declare tmpl text; added_count integer;
begin
  if target_table = 'visits' then tmpl := 'visit_template';
  elsif target_table = 'visits_dev' then tmpl := 'visit_template_dev';
  else raise exception 'top_up_visits: target_table % is not allowed', target_table; end if;
  if p_through < p_from then raise exception 'top_up_visits: p_through % is before p_from %', p_through, p_from; end if;
  if (p_through - p_from) > 366 then raise exception 'top_up_visits: range exceeds 366 days'; end if;

  execute format($q$
    with slot as (
      select t.*,
             greatest($1::date, t.active_from,
                      coalesce((select max(v.visit_date) + 1 from public.%1$I v
                                where v.sort_order = t.sort_order
                                  and (t.weekday is null or extract(dow from v.visit_date)::smallint = t.weekday)
                                  and v.visit_date >= t.active_from), t.active_from)) as start_day,
             least($2::date, coalesce(t.active_to, $2::date)) as end_day
      from public.%2$I t
    )
    insert into public.%1$I (visit_date, section, sort_order, time_label, patient_name, location, task, claimed_by, claimed_at)
    select d.day::date, s.section, s.sort_order, s.time_label, s.patient_name, s.location, s.task, null, null
    from   slot s
    cross join lateral generate_series(s.start_day::timestamp, s.end_day::timestamp, interval '1 day') as d(day)
    where  s.start_day <= s.end_day
      and  (s.weekday is null or s.weekday = extract(dow from d.day)::smallint)
    on conflict (visit_date, sort_order) do nothing
  $q$, target_table, tmpl)
    using p_from, p_through;
  get diagnostics added_count = row_count;
  return added_count;
end; $fn$;

-- 3. Grants: authenticated only, as db/011 does for the template functions.
--    Supabase's default privileges grant EXECUTE on every new public function to anon
--    directly, so revoking from PUBLIC alone leaves anon able to call it (found in the
--    rolled-back rehearsal on live, 2026-12-21). Revoke from anon explicitly too.
revoke execute on function public.add_template_slot(text,text,integer,text,text,text,text,smallint,date,date) from public, anon;
grant  execute on function public.add_template_slot(text,text,integer,text,text,text,text,smallint,date,date) to authenticated;
revoke execute on function public.top_up_visits(text,date,date) from public, anon;
grant  execute on function public.top_up_visits(text,date,date) to authenticated;

commit;

-- 4. Optional monthly top-up (owner's call; needs the pg_cron extension enabled in
--    Supabase). On the 1st of each month, extend every slot to the end of the month
--    three months ahead. Practice table first; the live line only on the owner's go.
--
-- select cron.schedule('top-up-visits-dev', '0 6 1 * *',
--   $$select public.top_up_visits('visits_dev', (date_trunc('month', current_date) + interval '4 months' - interval '1 day')::date)$$);
-- select cron.schedule('top-up-visits', '0 6 1 * *',
--   $$select public.top_up_visits('visits', (date_trunc('month', current_date) + interval '4 months' - interval '1 day')::date)$$);
