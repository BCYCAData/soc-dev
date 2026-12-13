import assert from 'node:assert/strict';
import { test } from 'node:test';
import { referenceClient, ReferenceError } from '../../src/lib/server/reference/client.ts';
import { validateAddress, propertySnapshot } from '../../src/lib/server/reference/workflow.ts';

const point = { type: 'Point', coordinates: [152.3, -31.9] };
const polygon = {
	type: 'MultiPolygon',
	coordinates: [
		[
			[
				[152.29, -31.91],
				[152.31, -31.91],
				[152.31, -31.89],
				[152.29, -31.91]
			]
		]
	]
};
const address = {
	pid: 'GNAF1',
	label: '1 TEST RD TAREE NSW 2430',
	locality_name: 'TAREE',
	postcode: '2430',
	principaladdresssiteoid: 9001,
	propid: 123,
	release_id: '2026-11_2026-11-18',
	address_site_pid: 'SITE1',
	approximate: false,
	property_available: true,
	point,
	lot_id: '1//DP123'
};
function fixture(options = {}) {
	const calls = [];
	let windows = 0;
	const app = async (name, args) => {
		calls.push({ name, args });
		if (name === 'reference_custom_address') return options.custom ?? null;
		if (name === 'reference_address_area')
			return (
				options.area ?? { eligible: true, community: 'BCYCA', kyng: 'KYNG1', point_7844: 'hex' }
			);
		throw Error(`Unexpected app RPC ${name}`);
	};
	const reference = async (name, args) => {
		calls.push({ name, args });
		if (options.offline) throw new ReferenceError('Service unavailable');
		if (name === 'match_address')
			return options.match ?? { matched: true, address: { ...address, ...options.address } };
		if (name === 'address') return { ...address, ...options.address, ...options.fresh };
		if (name === 'property')
			return (
				options.property ?? {
					propid: 123,
					release_id: address.release_id,
					geometry: polygon,
					cadids: [456, 789]
				}
			);
		if (name === 'access_points' && options.access) return options.access;
		if (name === 'access_points')
			return options.noAccess
				? null
				: {
						principaladdresssiteoid: 9001,
						release_id: address.release_id,
						points: { type: 'MultiPoint', coordinates: [point.coordinates, [152.3001, -31.9]] },
						ways: {
							type: 'MultiLineString',
							coordinates: [
								[
									[152.3, -31.9],
									[152.301, -31.9]
								]
							]
						}
					};
		if (name === 'release_changes')
			return {
				reset_required: false,
				current_delivery: options.corrected && ++windows > 1 ? 3 : 2
			};
		if (name === 'current_release')
			return [{ release_id: options.currentRelease ?? address.release_id }];
		throw Error(`Unexpected reference RPC ${name}`);
	};
	return { app, reference, calls };
}
async function valid(f) {
	return validateAddress(f.app, f.reference, '1 Test Road', 'Taree');
}

test('exact match uses normalised input, app-owned containment and canonical labels', async () => {
	const f = fixture();
	const result = await valid(f);
	assert.equal(result.status, 200);
	assert.equal(result.validaddressstreet, '1 TEST RD');
	assert.equal(result.community, 'BCYCA');
	assert.equal(result.principaladdresssiteoid, 9001);
	assert.deepEqual(
		f.calls.map((c) => c.name),
		['reference_custom_address', 'match_address', 'reference_address_area']
	);
	assert.deepEqual(f.calls[1].args, { street: '1 TEST ROAD', locality: 'TAREE' });
});
test('curated exceptions precede and survive an unavailable reference service', async () => {
	const f = fixture({
		offline: true,
		custom: {
			id: 10,
			street: '1 TEST ROAD',
			locality: 'TAREE',
			postcode: '2430',
			principaladdresssiteoid: 9001,
			point
		}
	});
	const result = await valid(f);
	assert.equal(result.status, 200);
	assert.equal(result.found_in_custom, true);
	assert.equal(result.custom_address_id, 10);
	assert.equal(
		f.calls.some((c) => c.name === 'match_address'),
		false
	);
});
for (const reason of ['not_found', 'ambiguous'])
	test(`exact ${reason} never uses a fuzzy fallback`, async () => {
		const f = fixture({ match: { matched: false, reason } });
		const result = await valid(f);
		assert.equal(result.status, 403);
		assert.equal(result.reason, reason);
		assert.equal(f.calls.length, 2);
	});
test('duplicate curated addresses fail closed without falling through', async () => {
	const f = fixture({ custom: { ambiguous: true } });
	assert.equal((await valid(f)).reason, 'ambiguous');
	assert.equal(f.calls.length, 1);
});
for (const options of [
	{ address: { approximate: true } },
	{ address: { principaladdresssiteoid: null } },
	{ area: { eligible: false } }
]) {
	test(`registration eligibility fails closed for ${JSON.stringify(options)}`, async () =>
		assert.equal((await valid(fixture(options))).status, 404));
}
test('validation remains available when optional property geometry is absent', async () => {
	const f = fixture({ address: { property_available: false } });
	const result = await valid(f);
	assert.equal(result.status, 200);
	assert.equal(result.property_available, false);
	await assert.rejects(() => propertySnapshot(result, f.reference), /boundary is unavailable/);
});
for (const value of [null, '', {}, 'x'.repeat(251)])
	test(`invalid street ${JSON.stringify(value).slice(0, 30)} is rejected before I/O`, async () => {
		const f = fixture();
		await assert.rejects(
			() => validateAddress(f.app, f.reference, value, 'Taree'),
			/Enter a street/
		);
		assert.equal(f.calls.length, 0);
	});
test('malformed upstream points and incomplete matches fail closed', async () => {
	for (const patch of [
		{ point: { type: 'Point', coordinates: [NaN, 0] } },
		{ pid: null },
		{ release_id: null },
		{ approximate: null }
	]) {
		await assert.rejects(() => valid(fixture({ address: patch })), ReferenceError);
	}
});
test('snapshots preserve all access geometries, source IDs and pinned release/delivery', async () => {
	const f = fixture();
	const result = await propertySnapshot(await valid(f), f.reference);
	assert.equal(result.gnaf_pid, 'GNAF1');
	assert.equal(result.propid, 123);
	assert.deepEqual(result.cadids, [456, 789]);
	assert.equal(result.delivery_id, 2);
	assert.equal(result.release_id, address.release_id);
	assert.equal(result.access_points.coordinates.length, 2);
	assert.equal(result.access_ways.type, 'MultiLineString');
});
test('missing access data remains null and never becomes a fabricated point', async () => {
	const f = fixture({ noAccess: true });
	const result = await propertySnapshot(await valid(f), f.reference);
	assert.equal(result.access_points, null);
	assert.equal(result.access_ways, null);
});
for (const options of [
	{ currentRelease: 'next' },
	{ corrected: true },
	{ property: { propid: 124, release_id: address.release_id, geometry: polygon, cadids: [] } },
	{ fresh: { point: { ...point, coordinates: [152.31, -31.9] } } }
]) {
	test(`mixed delivery snapshot rejected: ${JSON.stringify(options)}`, async () => {
		const f = fixture(options);
		await assert.rejects(async () => propertySnapshot(await valid(f), f.reference), ReferenceError);
	});
}
test('curated points can override the official point but must bind to the same published principal site', async () => {
	const custom = {
		id: 10,
		street: '1 TEST ROAD',
		locality: 'TAREE',
		postcode: '2430',
		principaladdresssiteoid: 9001,
		point: { ...point, coordinates: [152.3005, -31.9] }
	};
	const f = fixture({ custom });
	const result = await propertySnapshot(await valid(f), f.reference);
	assert.equal(result.source, 'custom_address');
	assert.deepEqual(result.point, custom.point);
	const mismatch = fixture({ custom: { ...custom, principaladdresssiteoid: 9999 } });
	await assert.rejects(
		async () => propertySnapshot(await valid(mismatch), mismatch.reference),
		/boundary is unavailable/
	);
});
test('HTTP client selects ref_api, bounds requests, and sends only its own reference credential', async () => {
	let captured;
	const rpc = referenceClient('https://reference.example', 'publishable-key', async (url, init) => {
		captured = { url: String(url), ...init };
		return Response.json({ matched: false, reason: 'not_found' });
	});
	await rpc('match_address', { street: '1 TEST RD', locality: 'TAREE' });
	assert.equal(captured.url, 'https://reference.example/rest/v1/rpc/match_address');
	assert.equal(captured.headers.apikey, 'publishable-key');
	assert.equal(captured.headers['Content-Profile'], 'ref_api');
	assert.equal(captured.headers.Authorization, undefined);
	assert.equal(captured.cache, 'no-store');
	assert.ok(captured.signal);
});
test('missing configuration, upstream errors, invalid JSON and timeouts are sanitised', async () => {
	await assert.rejects(
		() => referenceClient(undefined, undefined)('match_address', {}),
		/temporarily unavailable/
	);
	for (const request of [
		async () => new Response('private SQL error', { status: 500 }),
		async () => new Response('bad-json'),
		async () => {
			throw new Error('secret URL and token');
		}
	]) {
		await assert.rejects(
			() => referenceClient('https://reference.example', 'key', request)('match_address', {}),
			(e) => e instanceof ReferenceError && !/secret|SQL/.test(e.message)
		);
	}
});

test('singleton access geometries from ST_Union become complete multi geometries', async () => {
	const f = fixture({
		access: {
			principaladdresssiteoid: 9001,
			release_id: address.release_id,
			points: point,
			ways: {
				type: 'LineString',
				coordinates: [
					[152.3, -31.9],
					[152.301, -31.9]
				]
			}
		}
	});
	const result = await propertySnapshot(await valid(f), f.reference);
	assert.equal(result.access_points.type, 'MultiPoint');
	assert.equal(result.access_points.coordinates.length, 1);
	assert.equal(result.access_ways.type, 'MultiLineString');
	assert.equal(result.access_ways.coordinates.length, 1);
});

test('a nullable postcode does not invalidate an exact match, but cannot create an incomplete profile', async () => {
	const f = fixture({ address: { postcode: null, label: '1 TEST RD TAREE' } });
	const result = await valid(f);
	assert.equal(result.status, 200);
	assert.equal(result.validaddresspostcode, '');
	await assert.rejects(() => propertySnapshot(result, f.reference), /no postcode/);
});
test('snapshot metadata is reread within the pinned delivery window', async () => {
	const f = fixture({ fresh: { address_site_pid: 'UPDATED_SITE' } });
	const result = await propertySnapshot(await valid(f), f.reference);
	assert.equal(result.address_site_pid, 'UPDATED_SITE');
});
