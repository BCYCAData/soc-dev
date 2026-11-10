-- Revoke the residual `authenticated` / `anon` write GRANTs left behind by
-- `replace_temp_permissive_rls` (security audit v2.0, finding SEC-01).
--
-- WHY
-- ---
-- `replace_temp_permissive_rls` dropped the blanket `temp_permissive` policy and
-- replaced it with scoped policies, but deliberately kept the `authenticated`
-- write GRANT on the tables where "an admin or an owner legitimately writes
-- through RLS" (see that migration's DESIGN note). Admins are not a separate
-- Postgres role -- every logged-in user connects as `authenticated` -- so on any
-- table whose write path runs through PostgREST, the GRANT has to stay and the
-- RLS policy is the gate.
--
-- That reasoning is sound, but it was applied more broadly than the write paths
-- actually require. On five of these tables NOTHING writes through PostgREST at
-- all, so the GRANT buys nothing and leaves RLS as the single load-bearing
-- control on the tables that mint admin authority. This migration removes the
-- GRANT exactly where no write path depends on it.
--
-- WHAT WAS VERIFIED (against newprod, 2026-07-16)
-- ----------------------------------------------
-- For each table below: `grep` over the soc-dev app for PostgREST writes, plus
-- pg_proc / pg_trigger scans for any function or trigger that writes it.
--
--   REVOKE from authenticated -- no write path exists:
--     * user_permissions      -- written ONLY by sync_user_role_materialization()
--                                (SECURITY DEFINER, via the user_roles_materialize
--                                trigger); bypasses GRANT + RLS. Feeds the
--                                `permissions` JWT claim: the root of admin
--                                authority, and the v1.0 escalation target.
--     * user_communities      -- no app write, no function write, no trigger.
--                                Feeds the `community_slugs` claim.
--     * community_areas       -- app reads only (one SELECT in my-community).
--                                Also held redundant anon write GRANTs.
--     * street_type_aliases   -- no write path; read by get_query_address() and
--     * suburb_aliases           validate_street_address() (SELECT only).
--
--   KEEP for authenticated -- a live write path runs through RLS as the user:
--     * role_permissions      -- admin/site/roles/permissions writes it directly
--                                on the user client (insert/update/delete),
--                                gated by admin_manage_role_permissions.
--     * property_agent        -- residents upsert/delete their own rows, gated by
--                                user_manage_own_property_agent.
--     * user_postal_address   -- residents write their own rows, gated by
--                                user_manage_own_postal_address.
--
-- Revoking those three would 403 the admin role editor and the resident profile
-- forms. They keep the GRANT; RLS remains their gate, which is the intended
-- design for a schema where admins are `authenticated`.
--
-- anon: revoked on all eight. `anon` has no write path to any of them.
--
-- NOT INCLUDED -- user_property_profile_join
-- ------------------------------------------
-- SEC-01 cites this table as the pattern to mirror ("no DML grant to
-- authenticated, written only through create_property_for_user()"). Both halves
-- are false in newprod today: it carries INSERT/UPDATE/DELETE for BOTH anon and
-- authenticated, and create_property_for_user() is SECURITY **INVOKER**, so it
-- runs on the caller's privileges and DEPENDS on that GRANT. Revoking there
-- would break property creation. Left alone pending a decision on whether to
-- convert create_property_for_user() to SECURITY DEFINER first.
--
-- This migration is intentionally NOT applied automatically. Review, then apply
-- against newprod. A verification block is included at the bottom (commented).

BEGIN;

-- ==========================================================================
-- 1. anon -- redundant write GRANTs on all eight. anon never writes any of them.
-- ==========================================================================
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON
  public.user_permissions, public.role_permissions, public.user_communities,
  public.property_agent, public.user_postal_address,
  public.street_type_aliases, public.suburb_aliases, public.community_areas
FROM anon;

-- ==========================================================================
-- 2. authenticated -- only the tables with no PostgREST write path.
--    SELECT is left intact so the read policies keep working.
-- ==========================================================================
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON
  public.user_permissions, public.user_communities, public.community_areas,
  public.street_type_aliases, public.suburb_aliases
FROM authenticated;

COMMIT;

-- ==========================================================================
-- VERIFICATION (run after apply)
-- ==========================================================================
-- -- (a) anon holds no write grant on the eight; authenticated holds none on the
-- --     five. Expect exactly three rows: role_permissions, property_agent,
-- --     user_postal_address -- all grantee=authenticated.
-- SELECT table_name, grantee, string_agg(privilege_type, ', ' ORDER BY privilege_type)
-- FROM information_schema.role_table_grants
-- WHERE table_schema='public' AND grantee IN ('anon','authenticated')
--   AND privilege_type IN ('INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER')
--   AND table_name IN ('user_permissions','role_permissions','user_communities',
--     'property_agent','user_postal_address','street_type_aliases',
--     'suburb_aliases','community_areas')
-- GROUP BY table_name, grantee ORDER BY table_name, grantee;
--
-- -- (b) SELECT survived on the five (read policies still function):
-- SELECT table_name, grantee FROM information_schema.role_table_grants
-- WHERE table_schema='public' AND privilege_type='SELECT'
--   AND grantee IN ('anon','authenticated')
--   AND table_name IN ('user_permissions','user_communities','community_areas',
--     'street_type_aliases','suburb_aliases') ORDER BY table_name, grantee;
--
-- -- (c) The role materialiser still writes user_permissions. Change a user_roles
-- --     row for a test account and confirm user_permissions re-materialises.
--
-- -- (d) Smoke-test the three retained paths (they MUST still work):
-- --     * admin -> /admin/site/roles/permissions: add + delete a throwaway role
-- --     * resident -> personal-profile-form: save a postal address + property agent
--
-- ==========================================================================
-- ROLLBACK
-- ==========================================================================
-- BEGIN;
--   GRANT INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON
--     public.user_permissions, public.user_communities, public.community_areas,
--     public.street_type_aliases, public.suburb_aliases
--   TO authenticated;
--   GRANT INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON
--     public.user_permissions, public.role_permissions, public.user_communities,
--     public.property_agent, public.user_postal_address,
--     public.street_type_aliases, public.suburb_aliases, public.community_areas
--   TO anon;
-- COMMIT;
