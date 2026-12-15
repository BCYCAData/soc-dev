# Remote reference integration — M9

M9 implements phases 1–2 of the address-data-manager migration: address validation and
property creation. Implementation is local; hosted staging cutover is a separate step.
Maps, reports, the KYNG editor and reconciliation remain later phases. Their reference
copies, extract functions and scheduled jobs are retained until their last reader moves.

## Configuration and deployment

The consumer, not the manager, needs these server-only settings:

- `REFERENCE_SUPABASE_URL`: the reference project's URL.
- `REFERENCE_SUPABASE_ANON_KEY`: its publishable or legacy anon key. No service-role key
  is needed for reference reads.
- `PRIVATE_SUPABASE_SERVICE_ROLE_KEY`: the existing **consumer** service-role key, used
  only for trusted registration RPCs in the consumer project.

Local development uses `.env.local`; hosted deployments use their server environment.
Development reads `midcoast-staging`; SOCData-Prod reads `midcoast-prod`. Expose `ref_api`
on the reference projects; keep `ref` private. The client sends only the reference key,
never the consumer's JWT or service-role key, and selects the `ref_api` schema.
The client lives in `src/lib/server/reference/` and uses runtime private environment
variables, ten-second request deadlines, uncached responses and sanitised errors.

References: [Supabase custom schemas](https://supabase.com/docs/guides/api/using-custom-schemas)
and [SvelteKit server-only modules](https://svelte.dev/docs/kit/server-only-modules).

Apply `20261213090000_remote_reference_registration.sql` **only to the consumer's
app database**. It is not a manager/reference-project migration. Coordinate the migration
and M9 server deployment in a maintenance window: the new sign-up trigger requires the
registration token issued by the new server, so an old server cannot create users after
this migration. Existing sign-in and snapshots are retained. Do not roll back only one
side of that contract. Back up the consumer database before a hosted cutover.

After cutover, remove the unused `PUBLIC_GEOSCAPE_ADDRESS_API_KEY` from deployment
settings. Keep the tile key while existing maps still use the GNAF tile proxy. The old
validation RPCs lose browser/server execution grants; shared source tables and other consumers remain.

## Address validation

Sign-up, My Property and the admin address screen use the shared server workflow:

1. Look up an active `custom_address` through `reference_custom_address`, retaining the
   existing suburb aliases and curated point. Duplicate curated matches fail closed.
2. Otherwise call `ref_api.match_address(street, locality)`. No fuzzy/geocoder fallback
   is used. Ambiguous or unknown addresses return the existing not-found form outcome.
3. Call local `reference_address_area(point)` against app-owned community and KYNG
   polygons. Boundaries are included; overlapping/missing memberships are ineligible.
4. An exact, non-approximate point with a principal-site ID and unique memberships is
   eligible. Approximate and unlinked addresses remain visible but cannot register.

Address matching does not require optional property data. An exact match outside the
loaded property polygon can still validate; registration needs an available boundary.
The forms use required/length constraints, allowing units, abbreviations and one-word
street names. The exact matcher decides address validity. Admin results show exact-match
status without invented commercial confidence scores. Admin saves revalidate on the
server and use a correctly transformed 7844 point, not browser-posted coordinates.

## Trusted snapshots and sign-up

Before either sign-up or Add Property writes anything, the server revalidates the
submitted search text. Posted IDs, community, canonical strings and geometry are ignored.
It fetches `property` and `access_points`, rereads the address, and checks a fixed delivery
window through `release_changes`. A changed delivery, including a correction under the
same release ID, requires revalidation. Missing boundaries produce a clear error and no
partial registration. A curated exception keeps its point but must resolve to the same
published principal site before a reference boundary can be attached.

Snapshots store the G-NAF PID, address-site PID, `propid`, principal-site ID, `cadid`s,
release ID, target-local delivery ID and source. Geometry stays in EPSG:7844. All access
points and ways are retained; singleton `Point`/`LineString` API results are normalised
to their multi equivalents. `way_point` remains the first access point for old readers,
but may be null when the source supplies no point. Existing geometry RPC result columns
are preserved and their map bounds tolerate that missing point. A boundary is never
fabricated.

Only the consumer service role can call the new snapshot-accepting
`create_property_for_user(user_id, p_snapshot)` RPC. The server verifies the signed-in
user with `auth.getUser()` before using it. An advisory transaction lock serialises
registrations for the same principal site; repeated links are idempotent. Linking an
existing property preserves its geometry and release anchor, including legacy snapshots
whose provenance is still null. Backfilling/reconciliation is a later phase.

Sign-up additionally stores the trusted snapshot behind a random, email-bound token in
`private.reference_registration`. Only the server can prepare it. `auth.signUp` receives
that token, not geometry or membership metadata. The auth trigger consumes the token
once, within fifteen minutes, creates the community/user/property records and clears
user metadata in one transaction. Failed sign-ups roll back consumption and writes.
Expired tokens are removed on the next preparation. Direct untrusted sign-up metadata,
replays and email mismatches are rejected. Browser roles cannot insert links/profiles,
write snapshot geometry, prepare tokens or call either creation signature.

## Validation and local testing

```sh
npm run test:reference
npm run check
npm run build
```

Database and real-HTTP tests require Python 3 with `psycopg[binary]`, Docker and a local
PostGIS cluster. They create and drop uniquely named databases and containers; they
refuse a hosted PostgreSQL hostname. Supply the cluster connection in `M9_TEST_PG_URL`
without committing it, then run:

```sh
python -m unittest discover -s tests/reference -p 'test_*.py' -v
```

The HTTP test uses the released schema-v8 bundle under `tests/reference/vendor/`,
generated by `adm bundle`, with its source checksums. It exercises actual reference RPCs
and the consumer's token/trigger flow, rather than replacing reference SQL with mocks.
The additional PostgREST containers bind only to loopback; test geometry and emails are
synthetic. CI runs these tests after the full consumer migration replay. Supabase CLI
2.122.1 is pinned because CLI 3 removes the repository's existing `inbucket` configuration.

Before hosted cutover, test sign-up, Add Property and admin validation against staging,
including curated exceptions, units, missing/ambiguous addresses, unavailable boundaries,
reference outages, altered hidden IDs and same-release corrections. Confirm snapshot
provenance and privileges after creating a test property. Then repeat against production
only as part of its separately authorised cutover.

## Local verification — 2026-12-13

- Workflow/client tests and isolated PostGIS/HTTP tests passed, with no skips. They
  include concurrent registrations, same-release corrections, token abuse, rollback,
  complete access geometry and compatibility of existing map RPCs.
- The complete migration history replayed successfully on an isolated local Supabase
  stack. Type checking and the production build passed.
- Playwright exercised actual local sign-up, provenance persistence, My Property
  registration, idempotent relinking with forged hidden IDs, and permission-gated
  admin validation/save. The saved curated point was verified as SRID 7844. No browser
  errors were recorded. Reference SQL was the released v7 bundle; only the external
  development email allowlist was stubbed with a synthetic address.
- Changed files pass Prettier/ESLint and the style guard. Repository-wide lint still
  reports five pre-existing formatting failures and four pre-existing ESLint errors
  in untouched map/navigation/report files; these were confirmed in the original
  checkout and were not changed by M9.
- Hosted credentials and deployment remain deferred at the user's request. No live
  consumer or reference database was migrated by this implementation work.
