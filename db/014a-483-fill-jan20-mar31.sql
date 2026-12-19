-- 014a-483-fill-jan20-mar31.sql  (backlog 483) -- LIVE DATA FIX. Owner's explicit go only.
--
-- Adds the missing visits for the 14 standing slots from 2027-01-20 to 2027-03-31 on the
-- LIVE table. Uses only the existing generate_visits (db/009): additive, ON CONFLICT DO
-- NOTHING, claimed visits never touched, nothing deleted. Needs no other file applied.
-- The same call was run on the practice table on 2026-12-18 (visits_dev, 1260 rows,
-- 14 a day Jan-Mar) and checked at ?dev=1.
--
-- Paste the three parts into the Supabase SQL editor one at a time and read each result.

-- A. Before (expect, from the read-only check on 2026-12-19: Jan 278, Feb 28, Mar 2, claimed 0).
select to_char(visit_date, 'YYYY-MM') as month, count(*) as visits,
       count(*) filter (where claimed_by is not null) as claimed
from   public.visits
where  visit_date between date '2027-01-01' and date '2027-03-31'
group  by 1 order by 1;

-- B. The fix. Expect it to return 952 (Jan 20-31: 156, Feb: 364, Mar: 432).
select public.generate_visits(date '2027-01-20', date '2027-03-31', 'visits');

-- C. After. Expect Jan 434 (31 x 14), Feb 392 (28 x 14), Mar 434 (31 x 14), claimed unchanged,
--    and every day of Jan-Mar with 14 visits (the second query returns no rows).
select to_char(visit_date, 'YYYY-MM') as month, count(*) as visits,
       count(*) filter (where claimed_by is not null) as claimed
from   public.visits
where  visit_date between date '2027-01-01' and date '2027-03-31'
group  by 1 order by 1;

select visit_date, count(*) as visits
from   public.visits
where  visit_date between date '2027-01-01' and date '2027-03-31'
group  by 1 having count(*) <> 14 order by 1;
