-- Minimal app-owned schema for exercising the M9 migration in a disposable database.
create schema extensions;
create extension postgis with schema extensions;
create schema private;
create schema auth;
do $$ begin
    if not exists(select from pg_roles where rolname='anon') then create role anon; end if;
    if not exists(select from pg_roles where rolname='authenticated') then create role authenticated; end if;
    if not exists(select from pg_roles where rolname='service_role') then create role service_role; end if;
end $$;
create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb,raw_app_meta_data jsonb);
create table public.community_areas(id uuid primary key,community text,geom extensions.geometry(MultiPolygon,7844));
create table public.kyng_areas(id uuid primary key,kyng text,geom extensions.geometry(Polygon,7844));
create table public.custom_address(id integer primary key,address text not null,suburb text,postcode text,
    principaladdresssiteoid bigint,addresspoint_geom extensions.geometry(Point,7844),
    startdate timestamp default now(),enddate timestamp default '3000-01-01');
create function public.get_query_address(address_text text,given_suburb text) returns text
language sql as $$ select upper(address_text||' '||given_suburb) $$;
create table public.property_profile(id uuid primary key,principaladdresssiteoid bigint not null,
    property_address_street text not null,property_address_suburb text not null,property_address_postcode text not null,
    community uuid references public.community_areas,kyng uuid references public.kyng_areas);
create table public.property_geometry(id uuid primary key references public.property_profile,
    principaladdresssiteoid bigint not null,address_point extensions.geometry(Point,7844) not null,
    way_point extensions.geometry(Point,7844) not null,property extensions.geometry(MultiPolygon,7844) not null,
    created_at timestamptz default now() not null,last_updated timestamptz default now() not null);
create table public.user_property_profile_join(user_id uuid references auth.users,property_id uuid references public.property_profile,
    search_address_street text,search_address_suburb text);
create table public.user_profile(id uuid primary key references auth.users,bcyca_profile_id uuid,
    mondrook_profile_id uuid,tinonee_profile_id uuid,external_profile_id uuid);
create table public.community_bcyca_profile(bcyca_profile_id uuid primary key);
create table public.community_mondrook_profile(mondrook_profile_id uuid primary key);
create table public.community_tinonee_profile(tinonee_profile_id uuid primary key);
create table public.community_external_profile(external_profile_id uuid primary key);
create function public.create_property_for_user(uuid,bigint,text,text,text,text,text) returns void language sql as $$select$$;
grant all on public.property_profile,public.property_geometry,public.user_property_profile_join to anon,authenticated;
alter table public.property_geometry enable row level security;
alter table public.property_profile enable row level security;
alter table public.user_property_profile_join enable row level security;

create function public.get_addresspoint_from_address(text,text,integer,text) returns jsonb language sql as $$select null::jsonb$$;
create function public.get_validated_addresspoint_from_address(text,text,integer,text) returns jsonb language sql as $$select null::jsonb$$;
create function public.check_gnaf_address_match(text,text,text,text,text) returns jsonb language sql as $$select null::jsonb$$;
