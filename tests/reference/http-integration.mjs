import assert from 'node:assert/strict';
import { referenceClient } from '../../src/lib/server/reference/client.ts';
import { validateAddress, propertySnapshot } from '../../src/lib/server/reference/workflow.ts';

const appUrl = process.env.M9_APP_TEST_URL;
const reference = referenceClient(
	process.env.M9_REFERENCE_TEST_URL,
	'local-public-test-key',
	async (url, init) => {
		// Supabase's gateway strips /rest/v1 before forwarding to PostgREST.
		const direct = new URL(url);
		direct.pathname = direct.pathname.replace(/^\/rest\/v1/, '');
		const response = await fetch(direct, init);
		if (!response.ok)
			console.error(
				'Test reference RPC failed',
				new URL(url).pathname,
				response.status,
				await response.clone().text()
			);
		return response;
	}
);
async function appRpc(name, args, token) {
	const response = await fetch(`${appUrl}/rpc/${name}`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			...(token ? { Authorization: `Bearer ${token}` } : {})
		},
		body: JSON.stringify(args)
	});
	assert.ok(response.ok, `${name}: HTTP ${response.status}`);
	return response.json();
}
const app = (name, args) => appRpc(name, args);
const address = await validateAddress(app, reference, '1 Test Road', 'Taree');
assert.equal(address.status, 200);
assert.equal(address.principaladdresssiteoid, 9001);
assert.equal(address.validaddressstreet, '1 TEST RD');
const snapshot = await propertySnapshot(address, reference);
assert.equal(snapshot.propid, 123);
assert.equal(snapshot.gnaf_pid, 'GNAF1');
assert.equal(snapshot.access_points.type, 'MultiPoint');
assert.equal(snapshot.access_ways.type, 'MultiLineString');
assert.equal(snapshot.cadids[0], 456);
assert.equal(snapshot.delivery_id, 1);
const denied = await fetch(`${appUrl}/rpc/prepare_reference_registration`, {
	method: 'POST',
	headers: { 'Content-Type': 'application/json' },
	body: JSON.stringify({ p_email: 'resident@example.test', p_snapshot: snapshot })
});
assert.ok([401, 403].includes(denied.status));
const ticket = await appRpc(
	'prepare_reference_registration',
	{
		p_email: 'resident@example.test',
		p_snapshot: snapshot
	},
	process.env.M9_SERVICE_TEST_TOKEN
);
console.log(JSON.stringify({ ticket, snapshot }));
