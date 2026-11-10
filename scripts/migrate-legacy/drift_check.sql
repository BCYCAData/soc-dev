-- Drift check: what has changed on old prod (oiwbamoupmoudqwautha) since the last legacy
-- migration run, and what the final run should produce. Read-only; outputs counts and
-- non-personal reference data only (no names/emails/phones -- custom_address rows are property
-- addresses already published in the seed migrations).
--
-- Run against OLD PROD, either pasted into the Dashboard SQL editor (single result set) or:
--   psql "$OLD_PROD_DB_URL" -f scripts/migrate-legacy/drift_check.sql
--
-- Baseline = the last run recorded in README.md: 181 users (newest created 2026-05-10 05:44:09
-- UTC), 44 unmatched address sentinels, custom_address ids 2-10 seeded by migrations
-- 20260715031800 + 20261030070000. Update the `baseline` CTE after each real load.
--
-- Why only these checks: the final run re-dumps and rebuilds every profile, so edits to existing
-- profiles need no tracking (old `profile` has no timestamps anyway). What does NOT flow through
-- transform.sql -- custom_address (seeded), reference tables (copied from dev), unknown tables --
-- is what can silently go missing.

begin transaction read only;

with baseline as (
    select 181                                as users,
           timestamptz '2026-05-10 05:44:09.708457+00' as users_through,
           44                                 as unmatched,
           array[2,3,4,5,6,7,8,9,10]          as seeded_custom_address_ids,
           date '2026-07-15'                  as reference_copied_on
),
-- same address matching as transform.sql step 1 (exact "street suburb" first, then street prefix)
norm as (
    select id,
        upper(regexp_replace(trim(coalesce(property_address_street,'')),'\s+',' ','g')) as street,
        upper(trim(coalesce(property_address_suburb,'')))                              as suburb
    from public.profile
),
matched as (
    select distinct n.id
    from norm n
    join public.address_point_extract_wgs84 ap
      on n.street <> '' and (
           upper(regexp_replace(trim(ap.address),'\s+',' ','g')) = n.street||' '||n.suburb
        or upper(regexp_replace(trim(ap.address),'\s+',' ','g')) like n.street||' %')
),
known_tables(t) as (values
    -- read by transform.sql
    ('profile'), ('survey_responses'), ('address_point_extract_wgs84'), ('community_areas'),
    -- seeded by migrations
    ('custom_address'),
    -- reference data copied from dev (scripts/migrate-reference)
    ('kyng_areas'), ('suburb_aliases'), ('street_type_aliases'),
    -- deliberately not migrated: old-app lookup and keep-alive heartbeat
    ('communities'), ('health_status')
),
checks(section, item, current_value, baseline_value, status) as (
    -- 1) Users: the final load must carry all of them
    select '1 users', 'auth.users',
           (select count(*) from auth.users)::text, b.users::text,
           case when (select count(*) from auth.users) = b.users then 'ok' else 'CHANGED' end
    from baseline b
    union all
    select '1 users', 'signed up after baseline (by month)',
           coalesce((select string_agg(m || ': ' || n, ', ' order by m) from (
                select to_char(date_trunc('month', created_at), 'YYYY-MM') m, count(*) n
                from auth.users, baseline b where created_at > b.users_through group by 1) x), 'none'),
           'none',
           case when exists (select 1 from auth.users, baseline b where created_at > b.users_through)
                then 'CHANGED' else 'ok' end
    from baseline
    union all
    select '1 users', 'auth users without a profile / profiles without a user',
           (select count(*) from auth.users a where not exists (select 1 from public.profile p where p.id = a.id))
           || ' / ' ||
           (select count(*) from public.profile p where not exists (select 1 from auth.users a where a.id = p.id)),
           '0 / 0',
           case when exists (select 1 from auth.users a where not exists (select 1 from public.profile p where p.id = a.id))
                  or exists (select 1 from public.profile p where not exists (select 1 from auth.users a where a.id = p.id))
                then 'CHECK' else 'ok' end
    union all
    select '1 users', 'auth users without a password hash',
           (select count(*) from auth.users where encrypted_password is null or encrypted_password = '')::text,
           '0',
           case when exists (select 1 from auth.users where encrypted_password is null or encrypted_password = '')
                then 'CHECK' else 'ok' end

    -- 2) Expected transform output (validate the load against these)
    union all
    select '2 expected load', 'property_profile rows (one per profile)',
           (select count(*) from public.profile)::text, b.users::text,
           case when (select count(*) from public.profile) = b.users then 'ok' else 'CHANGED' end
    from baseline b
    union all
    select '2 expected load', 'unmatched addresses (negative sentinels)',
           ((select count(*) from public.profile) - (select count(*) from matched))::text, b.unmatched::text,
           case when (select count(*) from public.profile) - (select count(*) from matched) = b.unmatched
                then 'ok' else 'CHANGED' end
    from baseline b
    union all
    select '2 expected load', 'survey_responses rows',
           (select count(*) from public.survey_responses)::text, '-',
           'info'

    -- 3) custom_address rows the seed migrations do not cover (seeded rows changed since, too)
    union all
    select '3 custom_address', 'id ' || ca.id || ': ' || ca.address,
           coalesce(ca.community, '(null)') || ' / oid ' || ca.principaladdresssiteoid
             || coalesce(' / ended ' || ca.enddate::date, ''),
           case when ca.id = any(b.seeded_custom_address_ids) then 'seeded' else 'not seeded' end,
           case when not ca.id = any(b.seeded_custom_address_ids) then 'NEEDS SEED'
                else 'CHECK (edited after seed)' end
    from public.custom_address ca, baseline b
    where not ca.id = any(b.seeded_custom_address_ids)
       or ca.lastupdate > ca.startdate + interval '1 minute'
       or ca.enddate is not null
    union all
    select '3 custom_address', 'seeded ids deleted on old prod',
           coalesce((select string_agg(s::text, ', ') from baseline b, unnest(b.seeded_custom_address_ids) s
                     where not exists (select 1 from public.custom_address ca where ca.id = s)), 'none'),
           'none',
           case when exists (select 1 from baseline b, unnest(b.seeded_custom_address_ids) s
                             where not exists (select 1 from public.custom_address ca where ca.id = s))
                then 'CHECK' else 'ok' end

    -- 4) Reference data edited on old prod after it was copied from dev (won't flow to new prod)
    union all
    select '4 reference', 'community_areas edited since copy',
           (select count(*) from public.community_areas, baseline b where last_updated > b.reference_copied_on)::text,
           '0',
           case when exists (select 1 from public.community_areas, baseline b where last_updated > b.reference_copied_on)
                then 'CHECK' else 'ok' end
    union all
    select '4 reference', 'kyng_areas edited since copy',
           (select count(*) from public.kyng_areas, baseline b where last_updated > b.reference_copied_on)::text,
           '0',
           case when exists (select 1 from public.kyng_areas, baseline b where last_updated > b.reference_copied_on)
                then 'CHECK' else 'ok' end
    -- Fingerprints: run the same two expressions on new prod; differing values = the tables diverged
    union all
    select '4 reference', 'suburb_aliases fingerprint',
           (select md5(string_agg(suburb_name || '=' || array_to_string(aliases, '|'), ';' order by suburb_name))
            from public.suburb_aliases),
           'compare with new prod', 'info'
    union all
    select '4 reference', 'street_type_aliases fingerprint',
           (select md5(string_agg(abbreviation || '=' || street_type, ';' order by abbreviation, street_type))
            from public.street_type_aliases),
           'compare with new prod', 'info'

    -- 5) Tables with data that no part of the plan accounts for
    union all
    select '5 unplanned tables', 'public.' || c.relname,
           (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from public.%I', c.relname), false, true, '')))[1]::text,
           '-', 'NOT IN PLAN'
    from pg_class c
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
      and c.relname not in (select t from known_tables)
)
select * from checks order by section, item;

rollback;
