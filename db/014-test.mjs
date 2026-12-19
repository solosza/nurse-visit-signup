// 014-test.mjs (backlog 483): proves db/014 and db/014a on a throwaway in-memory Postgres
// (PGlite), never on Supabase. Synthetic rows only ("Slot N" / "Room N"), shaped like the
// live problem: 14 open-ended slots, 13 of them generated only to 2027-01-19.
//
//   npm install @electric-sql/pglite      (anywhere; pass its folder as PGLITE_DIR)
//   PGLITE_DIR=<folder with node_modules> node db/014-test.mjs
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const req = createRequire(path.join(process.env.PGLITE_DIR || here, "package.json"));
const { PGlite } = await import(pathToFileURL(req.resolve("@electric-sql/pglite")).href);
const sql = (f) => readFileSync(path.join(here, f), "utf8");

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
};

async function fresh() {
  const db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated;
    create table public.visits (
      id bigserial primary key, visit_date date not null, section text, sort_order integer not null,
      time_label text, patient_name text, location text, task text, claimed_by text, claimed_at timestamptz);
    create table public.visits_dev (like public.visits including all);
    create unique index visits_date_slot_uidx on public.visits (visit_date, sort_order);
    create unique index visits_dev_date_slot_uidx on public.visits_dev (visit_date, sort_order);
    create table public.visit_template (
      id uuid primary key default gen_random_uuid(), weekday smallint, section text not null,
      sort_order integer not null, time_label text not null, patient_name text, location text, task text,
      active_from date not null, active_to date);`);
  // The repo's own functions: generate_visits (009) and the template functions (011), as on master.
  await db.exec(sql("009-generate-visits-function.sql").split(/^-- =+\s*$/m)[0]);
  await db.exec(sql("011-recurring-schedule.sql").split("-- 011a")[0]);
  // Live's shape: slots 15-27 from 2026-10-21, filled to 2027-01-19 (90 days); slot 28 from 2026-12-02 to 2027-03-02.
  for (const [tbl, tmpl] of [["visits", "visit_template"], ["visits_dev", "visit_template_dev"]]) {
    await db.exec(`delete from public.${tmpl};`);
    for (let s = 15; s <= 28; s++) {
      const from = s === 28 ? "2026-12-02" : "2026-10-21";
      const to = s === 28 ? "2027-03-02" : "2027-01-19";
      await db.exec(`
        insert into public.${tmpl} (section, sort_order, time_label, patient_name, location, active_from)
          values ('Section', ${s}, '${s - 6}:00 AM', 'Slot ${s}', 'Room ${s}', '${from}');
        insert into public.${tbl} (visit_date, section, sort_order, time_label, patient_name, location)
          select d::date, 'Section', ${s}, '${s - 6}:00 AM', 'Slot ${s}', 'Room ${s}'
          from generate_series('${from}'::date, '${to}'::date, interval '1 day') d;`);
    }
  }
  return db;
}

const one = async (db, q) => (await db.query(q)).rows[0];
const perDay = async (db, tbl) => (await db.query(`
  select count(*) filter (where n <> 14)::int as bad, count(*)::int as days, sum(n)::int as total from (
    select visit_date, count(*) n from public.${tbl}
    where visit_date between '2027-01-01' and '2027-03-31' group by 1) x`)).rows[0];

// 1. Before: the live symptom.
{
  const db = await fresh();
  const r = await one(db, `select count(*) filter (where visit_date between '2027-01-01' and '2027-01-19')::int a,
                                  count(*) filter (where visit_date between '2027-01-20' and '2027-01-31')::int b
                           from public.visits`);
  check("synthetic copy shows the symptom (Jan 1-19: 14 a day, Jan 20-31: 1 a day)", r.a === 19 * 14 && r.b === 12, JSON.stringify(r));

  // 2. 014a on the mirror: the existing generator, the exact live call.
  const added = (await one(db, `select public.generate_visits(date '2027-01-20', date '2027-03-31', 'visits') n`)).n;
  const d = await perDay(db, "visits");
  check("014a adds 952 and every day Jan-Mar has 14", added === 952 && d.bad === 0 && d.days === 90 && d.total === 1260,
        `added ${added}, ${JSON.stringify(d)}`);
}

// 3. 014 top_up_visits gives the same result, and keeps claims and deliberate deletions.
{
  const db = await fresh();
  await db.exec(sql("014-open-slot-horizon.sql"));
  await db.exec(`update public.visits set claimed_by = 'Nurse A', claimed_at = now() where visit_date = '2027-01-05' and sort_order = 16;
                 delete from public.visits where visit_date = '2027-01-10' and sort_order = 15;`);
  const added = (await one(db, `select public.top_up_visits('visits', date '2027-03-31', date '2026-12-19') n`)).n;
  const d = await perDay(db, "visits");
  const deleted = (await one(db, `select count(*)::int n from public.visits where visit_date = '2027-01-10' and sort_order = 15`)).n;
  const claim = await one(db, `select claimed_by from public.visits where visit_date = '2027-01-05' and sort_order = 16`);
  check("top_up_visits adds the same 952", added === 952, `added ${added}`);
  check("top_up_visits leaves a day an editor deleted deleted", deleted === 0 && d.bad === 1, `deleted-day rows ${deleted}, ${JSON.stringify(d)}`);
  check("top_up_visits never touches a claim", claim.claimed_by === "Nurse A");
  const again = (await one(db, `select public.top_up_visits('visits', date '2027-03-31', date '2026-12-19') n`)).n;
  check("top_up_visits is idempotent", again === 0, `second run added ${again}`);
  const devBefore = (await one(db, `select count(*)::int n from public.visits_dev`)).n;
  const devAdded = (await one(db, `select public.top_up_visits('visits_dev', date '2027-03-31', date '2026-12-19') n`)).n;
  const live = (await one(db, `select count(*)::int n from public.visits`)).n;
  check("visits_dev tops up from visit_template_dev and leaves visits alone",
        devAdded === 952 && live === 1260 - 1 + (await one(db, `select count(*)::int n from public.visits where visit_date < '2027-01-01'`)).n,
        `dev ${devBefore} + ${devAdded}`);

  // 4. add_template_slot (014) fills to the horizon, not a fixed 90 days.
  const res = (await one(db, `select public.add_template_slot('visits', 'Section', 40, '9:30 PM', 'Slot 40', 'Room 40', null, null, date '2026-12-19') r`)).r;
  check("add_template_slot fills a new slot to the table's horizon (2027-03-31), past 90 days (2027-03-19)",
        res.filled_to === "2027-03-31" && res.days_added === 103, JSON.stringify(res));
  const mon = (await one(db, `select public.add_template_slot('visits', 'Section', 41, '10:00 PM', null, null, null, 1::smallint, date '2026-12-19') r`)).r;
  const notMon = (await one(db, `select count(*)::int n from public.visits where sort_order = 41 and extract(dow from visit_date) <> 1`)).n;
  check("a weekday slot fills Mondays only", notMon === 0 && mon.days_added === 15, JSON.stringify(mon));

  // 5. Guards.
  const throws = async (q) => { try { await db.query(q); return false; } catch { return true; } };
  check("top_up_visits refuses a table outside the allowlist", await throws(`select public.top_up_visits('visit_template', date '2027-03-31')`));
  check("top_up_visits refuses more than 366 days", await throws(`select public.top_up_visits('visits', date '2028-12-31', date '2026-12-19')`));
  check("top_up_visits refuses an end before the start", await throws(`select public.top_up_visits('visits', date '2026-01-01', date '2026-12-19')`));
  const grants = await one(db, `select has_function_privilege('anon', 'public.top_up_visits(text,date,date)', 'execute') a,
                                       has_function_privilege('authenticated', 'public.top_up_visits(text,date,date)', 'execute') b`);
  check("only authenticated may run top_up_visits", grants.a === false && grants.b === true, JSON.stringify(grants));
}

// 6. The old add_template_slot (011) reproduces the bug: a fixed 90 days.
{
  const db = await fresh();
  await db.exec(`select public.generate_visits(date '2027-01-20', date '2027-03-31', 'visits')`);
  const r = (await one(db, `select public.add_template_slot('visits', 'Section', 40, '9:30 PM', null, null, null, null, date '2026-12-19', date '2026-12-19' + 90) r`)).r;
  const last = (await one(db, `select max(visit_date)::text d from public.visits where sort_order = 40`)).d;
  check("control: the 011 version stops a new slot at +90 days (the 483 cause)", last === "2027-03-19", `last ${last}, ${JSON.stringify(r)}`);
}

console.log(failed ? `${failed} FAILED` : "all passed");
process.exit(failed ? 1 : 0);
