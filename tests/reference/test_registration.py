"""Real PostGIS/role/trigger tests. M9_TEST_PG_URL must name a local cluster.

Uses a fresh database and never changes existing databases or a hosted project.
Requires psycopg 3 (available in the manager's development environment).
"""

import copy
from concurrent.futures import ThreadPoolExecutor
import threading
import os
from pathlib import Path
import unittest
import uuid

import psycopg
from psycopg.conninfo import conninfo_to_dict, make_conninfo
from psycopg.types.json import Jsonb

ROOT = Path(__file__).resolve().parents[2]
BASE = os.environ["M9_TEST_PG_URL"]
if conninfo_to_dict(BASE).get("host") not in ("localhost", "127.0.0.1", "::1"):
    raise RuntimeError("Integration tests require a local PostgreSQL cluster")

POINT = {"type": "Point", "coordinates": [152.3, -31.9]}
POLYGON = {
    "type": "Polygon",
    "coordinates": [
        [[152.29, -31.91], [152.31, -31.91], [152.31, -31.89], [152.29, -31.89], [152.29, -31.91]]
    ],
}
SNAPSHOT = dict(
    source="reference",
    custom_address_id=None,
    principaladdresssiteoid=9001,
    propid=123,
    gnaf_pid="GNAF1",
    address_site_pid="SITE1",
    cadids=[456, 789],
    release_id="2026-11_2026-11-18",
    delivery_id=2,
    street="1 TEST RD",
    locality="TAREE",
    postcode="2430",
    search_street="1 TEST ROAD",
    search_locality="TAREE",
    point=POINT,
    property=POLYGON,
    access_points={"type": "MultiPoint", "coordinates": [[152.3, -31.9], [152.3001, -31.9]]},
    access_ways={"type": "MultiLineString", "coordinates": [[[152.3, -31.9], [152.301, -31.9]]]},
)


class RegistrationTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.name = "soc_m9_test_" + uuid.uuid4().hex[:10]
        with psycopg.connect(BASE, autocommit=True) as c:
            c.execute(f'create database "{cls.name}"')
        cls.url = make_conninfo(BASE, dbname=cls.name)
        try:
            with psycopg.connect(cls.url, autocommit=True) as c:
                c.execute((ROOT / "tests/reference/registration_fixture.sql").read_text())
                c.execute(
                    (
                        ROOT
                        / "supabase/migrations/20261213090000_remote_reference_registration.sql"
                    ).read_text()
                )
                c.execute(
                    "create trigger on_auth_user_created after insert on auth.users for each row execute function private.handle_new_user()"
                )
                c.execute(
                    "insert into public.community_areas values (%s,'BCYCA',extensions.st_multi(extensions.st_transform(extensions.st_makeenvelope(152,-32,153,-31,4326),7844)))",
                    (uuid.uuid4(),),
                )
                c.execute(
                    "insert into public.kyng_areas values (%s,'KYNG1',extensions.st_transform(extensions.st_makeenvelope(152,-32,153,-31,4326),7844))",
                    (uuid.uuid4(),),
                )
        except Exception:
            cls.tearDownClass()
            raise

    @classmethod
    def tearDownClass(cls):
        with psycopg.connect(BASE, autocommit=True) as c:
            c.execute(f'drop database "{cls.name}" with(force)')

    def setUp(self):
        self.c = psycopg.connect(self.url)

    def tearDown(self):
        self.c.rollback()
        self.c.close()

    def ticket(self, email="resident@example.test", snapshot=None):
        self.c.execute("set local role service_role")
        ticket = self.c.execute(
            "select public.prepare_reference_registration(%s,%s)",
            (email, Jsonb(snapshot or SNAPSHOT)),
        ).fetchone()[0]
        self.c.execute("reset role")
        return ticket

    def signup(self, email="resident@example.test", ticket=None, metadata=None):
        user = uuid.uuid4()
        payload = (
            metadata
            if metadata is not None
            else {"reference_registration_token": str(ticket or self.ticket(email))}
        )
        self.c.execute(
            "insert into auth.users values(%s,%s,%s,%s)", (user, email, Jsonb(payload), Jsonb({}))
        )
        return user

    def test_signup_consumes_token_and_stores_complete_snapshot_in_gda2020(self):
        ticket = self.ticket()
        user = self.signup(ticket=ticket)
        self.assertEqual(
            self.c.execute("select count(*) from private.reference_registration").fetchone()[0], 0
        )
        row = self.c.execute(
            "select g.propid,g.gnaf_pid,g.cadids,g.release_id,g.reference_delivery_id,extensions.st_srid(g.property),extensions.st_numgeometries(g.access_points),extensions.geometrytype(g.access_ways),extensions.st_equals(g.way_point,extensions.st_geometryn(g.access_points,1)) from public.property_geometry g"
        ).fetchone()
        self.assertEqual(
            row,
            (123, "GNAF1", [456, 789], "2026-11_2026-11-18", 2, 7844, 2, "MULTILINESTRING", True),
        )
        self.assertEqual(
            self.c.execute(
                "select count(*) from public.user_property_profile_join where user_id=%s", (user,)
            ).fetchone()[0],
            1,
        )
        legacy = self.c.execute(
            "select * from public.get_property_geometry_for_user(%s)", (user,)
        ).fetchone()
        self.assertEqual(len(legacy), 7)
        self.assertEqual(legacy[1], 9001)
        self.assertIsNone(
            self.c.execute(
                "select raw_user_meta_data from auth.users where id=%s", (user,)
            ).fetchone()[0]
        )
        self.assertEqual(
            self.c.execute(
                "select raw_app_meta_data from auth.users where id=%s", (user,)
            ).fetchone()[0]["principaladdresssiteoid"],
            9001,
        )

    def test_unsigned_browser_metadata_cannot_create_properties(self):
        with self.assertRaisesRegex(psycopg.Error, "registration token"):
            self.signup(
                metadata={"principaladdresssiteoid": 9001, "community": "BCYCA", "point": POINT}
            )

    def test_token_is_email_bound(self):
        ticket = self.ticket("first@example.test")
        with self.assertRaisesRegex(psycopg.Error, "registration token"):
            self.signup("other@example.test", ticket=ticket)

    def test_expired_token_is_rejected(self):
        ticket = self.ticket()
        self.c.execute(
            "update private.reference_registration set expires_at=now()-interval '1 second'"
        )
        with self.assertRaisesRegex(psycopg.Error, "registration token"):
            self.signup(ticket=ticket)

    def test_replayed_token_is_rejected(self):
        ticket = self.ticket()
        self.signup(ticket=ticket)
        with self.assertRaisesRegex(psycopg.Error, "registration token"):
            self.signup(ticket=ticket)

    def test_failed_signup_rolls_back_token_consumption_and_all_writes(self):
        snapshot = {**SNAPSHOT, "property": None}
        ticket = self.ticket(snapshot=snapshot)
        with self.assertRaises(psycopg.Error), self.c.transaction():
            self.signup(ticket=ticket)
        self.assertEqual(
            self.c.execute("select count(*) from private.reference_registration").fetchone()[0], 1
        )
        self.assertEqual(
            self.c.execute("select count(*) from public.user_profile").fetchone()[0], 0
        )
        self.assertEqual(
            self.c.execute("select count(*) from public.property_profile").fetchone()[0], 0
        )

    def test_adding_property_is_idempotent_and_does_not_move_existing_anchor(self):
        user = self.signup()
        before = self.c.execute(
            "select extensions.st_asewkb(property),release_id from public.property_geometry"
        ).fetchone()
        snapshot = copy.deepcopy(SNAPSHOT)
        snapshot["release_id"] = "new"
        snapshot["property"]["coordinates"][0][1][0] = 152.32
        self.c.execute("set local role service_role")
        for _ in range(2):
            self.c.execute("select public.create_property_for_user(%s,%s)", (user, Jsonb(snapshot)))
        self.c.execute("reset role")
        self.assertEqual(
            self.c.execute("select count(*) from public.user_property_profile_join").fetchone()[0],
            1,
        )
        self.assertEqual(
            self.c.execute(
                "select extensions.st_asewkb(property),release_id from public.property_geometry"
            ).fetchone(),
            before,
        )

    def test_concurrent_residents_create_one_shared_property(self):
        users = [uuid.uuid4(), uuid.uuid4()]
        gate = threading.Barrier(2)
        snapshot = {**SNAPSHOT, "principaladdresssiteoid": 9002}

        def register(user):
            with psycopg.connect(self.url) as c:
                email = f"{user}@example.test"
                c.execute("set local role service_role")
                ticket = c.execute(
                    "select public.prepare_reference_registration(%s,%s)", (email, Jsonb(snapshot))
                ).fetchone()[0]
                c.execute("reset role")
                gate.wait(timeout=10)
                c.execute(
                    "insert into auth.users values(%s,%s,%s,%s)",
                    (user, email, Jsonb({"reference_registration_token": str(ticket)}), Jsonb({})),
                )

        try:
            with ThreadPoolExecutor(max_workers=2) as pool:
                list(pool.map(register, users))
            self.assertEqual(
                self.c.execute(
                    "select count(*) from public.property_profile where principaladdresssiteoid=9002"
                ).fetchone()[0],
                1,
            )
            self.assertEqual(
                self.c.execute(
                    "select count(*) from public.user_property_profile_join where user_id=any(%s)",
                    (users,),
                ).fetchone()[0],
                2,
            )
        finally:
            # These two connections commit to observe each other. Remove only their
            # synthetic rows so the remaining transaction-isolated tests stay clean.
            with psycopg.connect(self.url) as c:
                profiles = c.execute(
                    "select bcyca_profile_id from public.user_profile where id=any(%s)", (users,)
                ).fetchall()
                c.execute(
                    "delete from public.user_property_profile_join where user_id=any(%s)", (users,)
                )
                c.execute("delete from public.user_profile where id=any(%s)", (users,))
                for profile in profiles:
                    c.execute(
                        "delete from public.community_bcyca_profile where bcyca_profile_id=%s",
                        profile,
                    )
                c.execute("delete from auth.users where id=any(%s)", (users,))
                c.execute("delete from public.property_geometry where principaladdresssiteoid=9002")
                c.execute("delete from public.property_profile where principaladdresssiteoid=9002")

    def test_two_residents_share_property_without_duplicate_snapshot(self):
        self.signup("first@example.test")
        self.signup("second@example.test")
        self.assertEqual(
            self.c.execute("select count(*) from public.property_profile").fetchone()[0], 1
        )
        self.assertEqual(
            self.c.execute("select count(*) from public.user_property_profile_join").fetchone()[0],
            2,
        )

    def test_missing_access_geometry_is_null_not_an_invented_location(self):
        self.signup(
            ticket=self.ticket(snapshot={**SNAPSHOT, "access_points": None, "access_ways": None})
        )
        self.assertEqual(
            self.c.execute(
                "select way_point,access_points,access_ways from public.property_geometry"
            ).fetchone(),
            (None, None, None),
        )
        geometry = self.c.execute(
            "select public.get_property_geometry(id) from public.property_geometry"
        ).fetchone()[0]
        self.assertIsNotNone(geometry["bounds"][0][0])
        self.assertIsNone(geometry["way_point"]["geometry"])

    def test_rpc_and_table_privileges_block_forged_snapshot_writes(self):
        for role in ("anon", "authenticated"):
            for signature in (
                "public.prepare_reference_registration(text,jsonb)",
                "public.create_property_for_user(uuid,jsonb)",
                "public.create_property_for_user(uuid,bigint,text,text,text,text,text)",
                "public.get_addresspoint_from_address(text,text,integer,text)",
                "public.get_validated_addresspoint_from_address(text,text,integer,text)",
                "public.check_gnaf_address_match(text,text,text,text,text)",
            ):
                self.assertFalse(
                    self.c.execute(
                        "select has_function_privilege(%s,%s,'execute')", (role, signature)
                    ).fetchone()[0]
                )
            for table in (
                "public.property_profile",
                "public.property_geometry",
                "public.user_property_profile_join",
                "private.reference_registration",
            ):
                self.assertFalse(
                    self.c.execute(
                        "select has_table_privilege(%s,%s,'insert')", (role, table)
                    ).fetchone()[0]
                )
            with self.assertRaises(psycopg.errors.InsufficientPrivilege), self.c.transaction():
                self.c.execute(f"set local role {role}")
                self.c.execute(
                    "select public.create_property_for_user(%s,%s)", (uuid.uuid4(), Jsonb(SNAPSHOT))
                )

    def test_app_areas_include_boundary_and_reject_overlap(self):
        area = self.c.execute(
            "select public.reference_address_area(%s)", (Jsonb(POINT),)
        ).fetchone()[0]
        self.assertTrue(area["eligible"])
        self.assertEqual(area["community"], "BCYCA")
        self.assertTrue(
            self.c.execute(
                "select public.reference_address_area(%s)",
                (Jsonb({"type": "Point", "coordinates": [152, -32]}),),
            ).fetchone()[0]["eligible"]
        )
        self.c.execute(
            "insert into public.kyng_areas select %s,'overlap',geom from public.kyng_areas limit 1",
            (uuid.uuid4(),),
        )
        self.assertFalse(
            self.c.execute("select public.reference_address_area(%s)", (Jsonb(POINT),)).fetchone()[
                0
            ]["eligible"]
        )

    def test_custom_precedence_dates_and_point_export(self):
        self.c.execute(
            "insert into public.custom_address(id,address,suburb,postcode,principaladdresssiteoid,addresspoint_geom) values(10,'1 TEST ROAD TAREE','TAREE','2430',9001,extensions.st_transform(extensions.st_geomfromgeojson(%s),7844))",
            (Jsonb(POINT),),
        )
        self.c.execute("set local role anon")
        result = self.c.execute(
            "select public.reference_custom_address('1 Test Road','Taree')"
        ).fetchone()[0]
        self.assertEqual(result["street"], "1 TEST ROAD")
        self.assertEqual(result["id"], 10)
        self.assertEqual(result["point"]["type"], "Point")
        self.c.execute("reset role")
        self.c.execute("update public.custom_address set enddate=now()-interval '1 second'")
        self.assertIsNone(
            self.c.execute(
                "select public.reference_custom_address('1 Test Road','Taree')"
            ).fetchone()[0]
        )

    def test_new_snapshot_does_not_read_legacy_project_tables(self):
        # The fixture deliberately has no project_* tables. Signup/creation must
        # succeed entirely from the server snapshot and app-owned area geometry.
        self.signup()
        self.assertEqual(
            self.c.execute("select count(*) from public.property_geometry").fetchone()[0], 1
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
