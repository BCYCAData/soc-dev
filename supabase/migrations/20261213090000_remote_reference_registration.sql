-- M9: app-owned containment and trusted snapshots from the remote reference API.
-- No reference tables are dropped: maps, reports and the editor move in later phases.
begin;
set local search_path = public, extensions, pg_temp;

alter table public.property_geometry
    add column propid bigint,
    add column gnaf_pid text,
    add column address_site_pid text,
    add column cadids bigint[],
    add column release_id text,
    add column reference_delivery_id bigint,
    add column snapshot_source text,
    add column custom_address_id integer,
    add column access_points extensions.geometry(MultiPoint,7844),
    add column access_ways extensions.geometry(MultiLineString,7844);
-- An access site may have ways only, or no published access geometry.
-- Keep the old representative Point column for existing map/report readers.
alter table public.property_geometry alter column way_point drop not null;

create function public.reference_custom_address(street text, locality text)
returns jsonb language sql stable security definer
set search_path = public, extensions, pg_temp as $$
    with matches as materialized (
        select c.* from public.custom_address c
        where upper(c.address)=any(string_to_array(public.get_query_address(upper(street),upper(locality)),','))
          and c.startdate<=now() and c.enddate>now()
    )
    select case when count(*)>1 then jsonb_build_object('ambiguous',true)
        else (select jsonb_build_object('id',id,
            'street',case when right(upper(address),length(suburb)+1)=' '||upper(suburb)
                then left(address,length(address)-length(suburb)-1) else address end,
            'locality',suburb,'postcode',postcode,'principaladdresssiteoid',principaladdresssiteoid,
            'point',st_asgeojson(st_transform(addresspoint_geom,4326))::jsonb)
            from matches) end from matches
$$;

create function public.reference_address_area(geojson jsonb)
returns jsonb language plpgsql stable security definer
set search_path = public, extensions, pg_temp as $$
declare g geometry; communities uuid[]; kyngs uuid[]; community_name text; kyng_name text;
begin
    if geojson is null or octet_length(geojson::text)>1000 then
        raise exception 'Supply a WGS84 Point';
    end if;
    g:=st_geomfromgeojson(geojson);
    if st_srid(g)<>4326 or geometrytype(g)<>'POINT' or st_isempty(g)
       or not st_isvalid(g) or st_x(g) not between -180 and 180
       or st_y(g) not between -90 and 90 then raise exception 'Supply a WGS84 Point'; end if;
    g:=st_transform(g,7844);
    select array_agg(id order by id) into communities from public.community_areas where st_covers(geom,g);
    select array_agg(id order by id) into kyngs from public.kyng_areas where st_covers(geom,g);
    if cardinality(communities)=1 and cardinality(kyngs)=1 then
        select community into community_name from public.community_areas where id=communities[1];
        select kyng into kyng_name from public.kyng_areas where id=kyngs[1];
        return jsonb_build_object('eligible',true,'community',community_name,'kyng',kyng_name,
            'community_id',communities[1],'kyng_id',kyngs[1],
            'point_7844',encode(st_asewkb(g),'hex'));
    end if;
    return jsonb_build_object('eligible',false,'community',null,'kyng',null,'point_7844',encode(st_asewkb(g),'hex'));
end
$$;
revoke all on function public.reference_custom_address(text,text),
    public.reference_address_area(jsonb) from public;
grant execute on function public.reference_custom_address(text,text),
    public.reference_address_area(jsonb) to anon,authenticated,service_role;

-- Only the app server may submit snapshots. An opaque, email-bound ticket is the
-- sole input trusted by the auth trigger; raw signup metadata is never geometry.
create table private.reference_registration (
    id uuid primary key default gen_random_uuid(),
    email text not null,
    snapshot jsonb not null,
    created_at timestamptz not null default now(),
    expires_at timestamptz not null default now()+interval '15 minutes'
);
alter table private.reference_registration enable row level security;
revoke all on private.reference_registration from public,anon,authenticated;

create function private.reference_property(p_user_id uuid, snapshot jsonb)
returns uuid language plpgsql security definer
set search_path = public, extensions, pg_temp as $$
declare site bigint; v_property_id uuid; p geometry; a geometry; points geometry; ways geometry;
        area jsonb; linked boolean;
begin
    if snapshot is null or octet_length(snapshot::text)>2000000
        or nullif(snapshot->>'release_id','') is null or nullif(snapshot->>'gnaf_pid','') is null
        or coalesce((snapshot->>'propid')::bigint,0)<=0
        or coalesce((snapshot->>'delivery_id')::bigint,0)<=0
        or coalesce(snapshot->>'source','') not in ('reference','custom_address')
        or coalesce(jsonb_typeof(snapshot->'cadids'),'')<>'array'
        or nullif(btrim(snapshot->>'street'),'') is null
        or nullif(btrim(snapshot->>'locality'),'') is null
        or nullif(btrim(snapshot->>'postcode'),'') is null then
        raise exception 'A complete reference snapshot is required';
    end if;
    site:=(snapshot->>'principaladdresssiteoid')::bigint;
    if site is null or site<=0 then raise exception 'A published principal address site is required'; end if;
    a:=st_geomfromgeojson(snapshot->'point');
    p:=st_geomfromgeojson(snapshot->'property');
    if a is null or p is null or st_srid(a)<>4326 or st_srid(p)<>4326
        or geometrytype(a)<>'POINT' or geometrytype(p) not in ('POLYGON','MULTIPOLYGON')
        or st_isempty(a) or st_isempty(p) or not st_isvalid(a) or not st_isvalid(p) then
        raise exception 'A valid WGS84 address point and property boundary are required';
    end if;
    area:=public.reference_address_area(snapshot->'point');
    if not (area->>'eligible')::boolean then raise exception 'Address is outside the service communities'; end if;
    a:=st_transform(a,7844); p:=st_multi(st_transform(p,7844));
    if snapshot->'access_points' is not null and snapshot->'access_points'<>'null'::jsonb then
        points:=st_geomfromgeojson(snapshot->'access_points');
        if st_srid(points)<>4326 or geometrytype(points)<>'MULTIPOINT' or st_isempty(points)
            or not st_isvalid(points) then raise exception 'Invalid access points'; end if;
        points:=st_transform(points,7844);
    end if;
    if snapshot->'access_ways' is not null and snapshot->'access_ways'<>'null'::jsonb then
        ways:=st_geomfromgeojson(snapshot->'access_ways');
        if st_srid(ways)<>4326 or geometrytype(ways)<>'MULTILINESTRING' or st_isempty(ways)
            or not st_isvalid(ways) then raise exception 'Invalid access ways'; end if;
        ways:=st_transform(ways,7844);
    end if;
    -- Serialise registration of the same principal site, including concurrent users.
    perform pg_advisory_xact_lock(hashtextextended('reference-property:'||site,0));
    select id into v_property_id from public.property_profile where principaladdresssiteoid=site order by id limit 1;
    if v_property_id is null then
        insert into public.property_profile(id,principaladdresssiteoid,property_address_street,
            property_address_suburb,property_address_postcode,community,kyng)
        values(gen_random_uuid(),site,snapshot->>'street',snapshot->>'locality',snapshot->>'postcode',
            (area->>'community_id')::uuid,(area->>'kyng_id')::uuid) returning id into v_property_id;
        insert into public.property_geometry(id,principaladdresssiteoid,address_point,way_point,property,
            propid,gnaf_pid,address_site_pid,cadids,release_id,reference_delivery_id,snapshot_source,
            custom_address_id,access_points,access_ways)
        values(v_property_id,site,a,st_geometryn(points,1),p,(snapshot->>'propid')::bigint,
            snapshot->>'gnaf_pid',snapshot->>'address_site_pid',
            array(select value::bigint from jsonb_array_elements_text(snapshot->'cadids')),
            snapshot->>'release_id',(snapshot->>'delivery_id')::bigint,snapshot->>'source',
            (snapshot->>'custom_address_id')::integer,points,ways);
    end if;
    -- Existing property snapshots remain unchanged: a new link must not silently
    -- move a resident's asset/RLS anchor or label old geometry as a newer release.
    select exists(select from public.user_property_profile_join j
        where j.user_id=p_user_id and j.property_id=v_property_id) into linked;
    if not linked then
        insert into public.user_property_profile_join(user_id,property_id,search_address_street,search_address_suburb)
        values(p_user_id,v_property_id,snapshot->>'search_street',snapshot->>'search_locality');
    end if;
    return v_property_id;
end
$$;
revoke all on function private.reference_property(uuid,jsonb) from public,anon,authenticated;

create function public.create_property_for_user(user_id uuid,p_snapshot jsonb)
returns uuid language sql security definer
set search_path = public, extensions, pg_temp as $$
    select private.reference_property(user_id,p_snapshot)
$$;
revoke all on function public.create_property_for_user(uuid,jsonb) from public,anon,authenticated;
grant execute on function public.create_property_for_user(uuid,jsonb) to service_role;
-- Retire the old untrusted-geometry/local-copy creation path.
revoke all on function public.create_property_for_user(uuid,bigint,text,text,text,text,text)
    from public,anon,authenticated,service_role;
revoke execute on function public.get_addresspoint_from_address(text,text,integer,text),
    public.get_validated_addresspoint_from_address(text,text,integer,text),
    public.check_gnaf_address_match(text,text,text,text,text)
    from public,anon,authenticated,service_role;
-- Links are now written by the trusted server RPC/trigger, not directly by a browser.
revoke insert,update on public.user_property_profile_join from anon,authenticated;
revoke insert on public.property_profile,public.property_geometry from anon,authenticated;
revoke update on public.property_geometry from anon,authenticated;

create function public.prepare_reference_registration(p_email text,p_snapshot jsonb)
returns uuid language plpgsql security definer
set search_path = public, extensions, pg_temp as $$
declare ticket uuid;
begin
    if nullif(btrim(p_email),'') is null or octet_length(p_snapshot::text)>2000000 or p_snapshot is null then
        raise exception 'Email and reference snapshot are required';
    end if;
    delete from private.reference_registration where expires_at<now();
    insert into private.reference_registration(email,snapshot)
    values(lower(btrim(p_email)),p_snapshot) returning id into ticket;
    return ticket;
end
$$;
revoke all on function public.prepare_reference_registration(text,jsonb) from public,anon,authenticated;
grant execute on function public.prepare_reference_registration(text,jsonb) to service_role;

create or replace function private.handle_new_user()
returns trigger language plpgsql security definer
set search_path = public, extensions, pg_temp as $$
declare snapshot jsonb; area jsonb; profile_id uuid:=gen_random_uuid(); community_name text;
begin
    delete from private.reference_registration
        where id=(new.raw_user_meta_data->>'reference_registration_token')::uuid
          and email=lower(new.email) and expires_at>now()
        returning reference_registration.snapshot into snapshot;
    if snapshot is null then raise exception 'A valid address registration token is required'; end if;
    area:=public.reference_address_area(snapshot->'point');
    if not (area->>'eligible')::boolean then raise exception 'Address is outside the service communities'; end if;
    community_name:=area->>'community';
    case community_name
        when 'BCYCA' then
            insert into public.user_profile(id,bcyca_profile_id) values(new.id,profile_id);
            insert into public.community_bcyca_profile(bcyca_profile_id) values(profile_id);
        when 'Mondrook' then
            insert into public.user_profile(id,mondrook_profile_id) values(new.id,profile_id);
            insert into public.community_mondrook_profile(mondrook_profile_id) values(profile_id);
        when 'Tinonee' then
            insert into public.user_profile(id,tinonee_profile_id) values(new.id,profile_id);
            insert into public.community_tinonee_profile(tinonee_profile_id) values(profile_id);
        when 'External' then
            insert into public.user_profile(id,external_profile_id) values(new.id,profile_id);
            insert into public.community_external_profile(external_profile_id) values(profile_id);
        else raise exception 'Unsupported service community';
    end case;
    perform private.reference_property(new.id,snapshot);
    update auth.users set raw_app_meta_data=coalesce(raw_app_meta_data,'{}'::jsonb)||
        jsonb_build_object('principaladdresssiteoid',(snapshot->>'principaladdresssiteoid')::bigint,'kit_date',null),
        raw_user_meta_data=null where id=new.id;
    return new;
end
$$;
-- Shared reference copies and other HTTP functions stay until their last consumer
-- moves (M10+); no CASCADE or source-table deletion belongs in this migration.
-- Preserve existing geometry RPC shapes and handle missing access points.

CREATE OR REPLACE FUNCTION "public"."get_property_geometries"() RETURNS SETOF "jsonb"
    LANGUAGE "plpgsql"
    SET "search_path" TO '$user', 'public', 'extensions'
    AS $$
DECLARE
    v_row record;
    combined_geom geometry;
BEGIN
    FOR v_row IN SELECT * FROM public.property_geometry LOOP
        -- Combine all geometries for this row
        combined_geom := ST_UnaryUnion(ST_Collect(array_remove(array[v_row.address_point,v_row.way_point,v_row.property],null)));

        RETURN NEXT json_build_object(
            'id', v_row.id,
            'principalAddressSiteOid', v_row.principaladdresssiteoid,
            'addressPoint', json_build_object(
                'type', 'Feature',
                'geometry', ST_AsGeoJSON(v_row.address_point)::jsonb,
                'properties', json_build_object(
                    'id', v_row.id,
                    'principalAddressSiteOid', v_row.principaladdresssiteoid,
                    'created_at', v_row.created_at,
                    'last_updated', v_row.last_updated
                )
            ),
            'wayPoint', json_build_object(
                'type', 'Feature',
                'geometry', ST_AsGeoJSON(v_row.way_point)::jsonb,
                'properties', json_build_object(
                    'id', v_row.id,
                    'principalAddressSiteOid', v_row.principaladdresssiteoid,
                    'created_at', v_row.created_at,
                    'last_updated', v_row.last_updated
                )
            ),
            'property', json_build_object(
                'type', 'Feature',
                'geometry', ST_AsGeoJSON(v_row.property)::jsonb,
                'properties', json_build_object(
                    'id', v_row.id,
                    'principalAddressSiteOid', v_row.principaladdresssiteoid,
                    'created_at', v_row.created_at,
                    'last_updated', v_row.last_updated
                )
            ),
            'bounds', json_build_object(
                '_southWest', json_build_array(ST_YMin(combined_geom), ST_XMin(combined_geom)),
                '_northEast', json_build_array(ST_YMax(combined_geom), ST_XMax(combined_geom))
            ),
            'center', json_build_object(
                'lat', ST_Y(ST_Centroid(combined_geom)),
                'lng', ST_X(ST_Centroid(combined_geom))
            )
        );
    END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION "public"."get_property_geometries"("p_id" "uuid") RETURNS SETOF "jsonb"
    LANGUAGE "plpgsql"
    SET "search_path" TO '$user', 'public', 'extensions'
    AS $$
DECLARE
    v_row record;
    combined_geom geometry;
BEGIN
    FOR v_row IN 
        SELECT * FROM public.property_geometry
        WHERE (id = p_id)
    LOOP
        -- Combine all geometries for this row
        SELECT ST_UnaryUnion(ST_Collect(array_remove(array[v_row.address_point,v_row.way_point,v_row.property],null))) INTO combined_geom;

        RETURN NEXT json_build_object(
            'id', v_row.id,
            'principalAddressSiteOid', v_row.principaladdresssiteoid,
            'addressPoint', json_build_object(
                'type', 'Feature',
                'geometry', ST_AsGeoJSON(v_row.address_point)::jsonb,
                'properties', json_build_object(
                    'id', v_row.id,
                    'principalAddressSiteOid', v_row.principaladdresssiteoid,
                    'created_at', v_row.created_at,
                    'last_updated', v_row.last_updated
                )
            ),
            'wayPoint', json_build_object(
                'type', 'Feature',
                'geometry', ST_AsGeoJSON(v_row.way_point)::jsonb,
                'properties', json_build_object(
                    'id', v_row.id,
                    'principalAddressSiteOid', v_row.principaladdresssiteoid,
                    'created_at', v_row.created_at,
                    'last_updated', v_row.last_updated
                )
            ),
            'property', json_build_object(
                'type', 'Feature',
                'geometry', ST_AsGeoJSON(v_row.property)::jsonb,
                'properties', json_build_object(
                    'id', v_row.id,
                    'principalAddressSiteOid', v_row.principaladdresssiteoid,
                    'created_at', v_row.created_at,
                    'last_updated', v_row.last_updated
                )
            ),
            'bounds', json_build_object(
                '_southWest', json_build_array(ST_YMin(combined_geom), ST_XMin(combined_geom)),
                '_northEast', json_build_array(ST_YMax(combined_geom), ST_XMax(combined_geom))
            ),
            'center', json_build_object(
                'lat', ST_Y(ST_Centroid(combined_geom)),
                'lng', ST_X(ST_Centroid(combined_geom))
            )
        );
    END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION "public"."get_property_geometry"("id_input" "uuid") RETURNS SETOF "jsonb"
    LANGUAGE "plpgsql"
    SET "search_path" TO '$user', 'public', 'extensions'
    AS $$
DECLARE
    combined_geom geometry;
BEGIN
    SELECT ST_UnaryUnion(ST_Collect(array_remove(array[pg.address_point,pg.way_point,pg.property],null))) 
    FROM public.property_geometry pg 
    WHERE pg.id = id_input
    INTO combined_geom;

    RETURN QUERY 
    SELECT jsonb_build_object(
        'address_point', jsonb_build_object(
            'type', 'Feature',
            'geometry', ST_AsGeoJSON(pg.address_point)::jsonb,
            'properties', jsonb_build_object(
                'feature_type', 'address_point',
                'id', pg.id,
                'principaladdresssiteoid', pg.principaladdresssiteoid,
                'created_at', pg.created_at,
                'last_updated', pg.last_updated
            )
        ),
        'way_point', jsonb_build_object(
            'type', 'Feature',
            'geometry', ST_AsGeoJSON(pg.way_point)::jsonb,
            'properties', jsonb_build_object(
                'feature_type', 'way_point',
                'id', pg.id,
                'principaladdresssiteoid', pg.principaladdresssiteoid,
                'created_at', pg.created_at,
                'last_updated', pg.last_updated
            )
        ),
        'property', jsonb_build_object(
            'type', 'Feature',
            'geometry', ST_AsGeoJSON(pg.property)::jsonb,
            'properties', jsonb_build_object(
                'feature_type', 'property',
                'id', pg.id,
                'principaladdresssiteoid', pg.principaladdresssiteoid,
                'created_at', pg.created_at,
                'last_updated', pg.last_updated
            )
        ),
        'bounds', json_build_array(
            json_build_array(ST_YMin(combined_geom), ST_XMin(combined_geom)),
            json_build_array(ST_YMax(combined_geom), ST_XMax(combined_geom))
        ),
        'centre', json_build_array(
            ST_Y(ST_Centroid(combined_geom)),
            ST_X(ST_Centroid(combined_geom))
        )
    ) FROM public.property_geometry pg 
    WHERE pg.id = id_input;
END;
$$;

create or replace function public.get_property_geometry_for_user(id_input uuid)
returns table(id uuid,principaladdresssiteoid bigint,address_point extensions.geometry,
    way_point extensions.geometry,property extensions.geometry,created_at timestamptz,last_updated timestamptz)
language sql stable security definer set search_path=public,extensions,pg_temp as $$
    select g.id,g.principaladdresssiteoid,g.address_point,g.way_point,g.property,g.created_at,g.last_updated
    from public.property_geometry g
    where g.id in (select j.property_id from public.user_property_profile_join j where j.user_id=id_input)
$$;
revoke all on function public.get_property_geometry_for_user(uuid) from public,anon;
grant execute on function public.get_property_geometry_for_user(uuid) to authenticated,service_role;

notify pgrst,'reload schema';
commit;
