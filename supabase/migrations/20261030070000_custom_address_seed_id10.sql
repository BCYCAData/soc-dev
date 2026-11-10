-- Seed legacy custom_address id 10, added on old prod 2026-10-27 (after the ids 2-9 seed in
-- 20260715031800_custom_address_data_seed).
--
-- Provenance: old prod legacy.custom_address id 10 (community/address kept verbatim, incl. the
-- non-canonical "Extended" label, per the same data-owner decision as the original seed).
-- suburb/postcode and the address point (SRID 7844) were resolved from NSW Spatial Services
-- (NSW_Geocoded_Addressing_Theme, AddressPoint + AddressString) by principaladdresssiteoid
-- 4960097 on 2026-10-30, and captured here as static literals.
--
-- kyng is looked up against this database's kyng_areas rather than hard-coded: old prod has 25
-- KYNG areas but newprod carries the 27 curated in dev, and the point fell outside all 25.
-- NULL when the point is outside every KYNG polygon (or kyng_areas is not yet loaded).
--
-- Idempotent: ON CONFLICT does nothing. If newprod has already used id 10 for another row, this
-- is skipped silently -- check `select * from public.custom_address where id = 10` after applying.

set search_path = public, extensions;

insert into public.custom_address
    (id, address, community, principaladdresssiteoid, startdate, enddate,
     last_updated, createdby, suburb, postcode, kyng, addresspoint_geom)
select
    10, '3725 THE BUCKETTS WAY KRAMBACH', 'Extended', 4960097, '2026-10-27 02:48:37.366391', NULL,
    '2026-10-27 02:48:37.366391', NULL, 'KRAMBACH', '2429',
    (select ka.kyng from public.kyng_areas ka where ST_Intersects(ka.geom, pt.geom) limit 1),
    pt.geom
from (select 'SRID=7844;POINT(152.258758740 -32.050903877)'::geometry as geom) pt
on conflict (id) do nothing;

-- keep the identity sequence ahead of the restored ids
select setval('public.custom_address_id_seq',
              (select greatest(max(id), 1) from public.custom_address), true);
