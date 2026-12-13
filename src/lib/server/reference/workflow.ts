import { object, point, ReferenceError, type ObjectValue, type Rpc } from './client.ts';

export interface ValidatedAddress {
	status: number;
	searchaddressstreet: string;
	searchaddresssuburb: string;
	validaddressstreet: string;
	validaddresssuburb: string;
	validaddresspostcode: string;
	principaladdresssiteoid: number | null;
	community: string;
	kyng: string;
	geojson: ObjectValue | null;
	addresspoint_geom: string | null;
	found_in_custom: boolean;
	found_in_project: boolean;
	approximate: boolean;
	property_available: boolean;
	address: ObjectValue | null;
	custom_address_id: number | null;
	reason?: string;
	geocoder_result: ObjectValue;
	matchcodes: ObjectValue;
}

function text(value: unknown): string {
	return typeof value === 'string' ? value : '';
}
function identifier(value: unknown): number | null {
	return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}
function streetPart(a: ObjectValue, fallback: string): string {
	const locality = text(a.locality_name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const postcode = text(a.postcode).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	return (
		text(a.label)
			.replace(new RegExp(`[, ]+${locality}(?: NSW)?${postcode ? ` ${postcode}` : ''}$`, 'i'), '')
			.trim() || fallback
	);
}

/** The local RPC reads curated exceptions and performs containment against app-owned areas. */
export async function validateAddress(
	app: Rpc,
	reference: Rpc,
	street: unknown,
	locality: unknown
): Promise<ValidatedAddress> {
	const inputStreet = text(street).trim().replace(/\s+/g, ' ').toUpperCase();
	const inputLocality = text(locality).trim().replace(/\s+/g, ' ').toUpperCase();
	if (
		inputStreet.length < 3 ||
		inputStreet.length > 250 ||
		!inputLocality ||
		inputLocality.length > 100
	) {
		throw new ReferenceError('Enter a street address and suburb.', 400);
	}
	const result: ValidatedAddress = {
		status: 403,
		searchaddressstreet: inputStreet,
		searchaddresssuburb: inputLocality,
		validaddressstreet: '',
		validaddresssuburb: '',
		validaddresspostcode: '',
		principaladdresssiteoid: null,
		community: '',
		kyng: '',
		geojson: null,
		addresspoint_geom: null,
		found_in_custom: false,
		found_in_project: false,
		approximate: false,
		property_available: false,
		address: null,
		custom_address_id: null,
		geocoder_result: { formattedAddress: '', matchType: 'noMatch' },
		matchcodes: {}
	};
	const custom = await app('reference_custom_address', {
		street: inputStreet,
		locality: inputLocality
	});
	if (custom !== null) {
		const c = object(custom);
		if (c.ambiguous) return { ...result, reason: 'ambiguous' };
		result.found_in_custom = true;
		result.custom_address_id = identifier(c.id);
		result.validaddressstreet = text(c.street);
		result.validaddresssuburb = text(c.locality);
		result.validaddresspostcode = text(c.postcode);
		result.principaladdresssiteoid = identifier(c.principaladdresssiteoid);
		if (c.point === null)
			throw new ReferenceError(
				'This curated address has no mapped location. Please contact the site administrator.',
				409
			);
		result.geojson = point(c.point);
	} else {
		const match = object(
			await reference('match_address', { street: inputStreet, locality: inputLocality })
		);
		if (match.matched !== true) {
			if (match.matched !== false || !['not_found', 'ambiguous'].includes(text(match.reason))) {
				throw new ReferenceError('The address service returned an invalid match.');
			}
			return { ...result, reason: text(match.reason) };
		}
		const a = object(match.address);
		if (
			!text(a.pid) ||
			!text(a.release_id) ||
			!text(a.locality_name) ||
			(a.postcode !== null && typeof a.postcode !== 'string') ||
			typeof a.approximate !== 'boolean' ||
			typeof a.property_available !== 'boolean'
		) {
			throw new ReferenceError('The address service returned an incomplete address.');
		}
		result.address = a;
		result.validaddressstreet = streetPart(a, inputStreet);
		result.validaddresssuburb = text(a.locality_name);
		result.validaddresspostcode = text(a.postcode);
		result.principaladdresssiteoid = identifier(a.principaladdresssiteoid);
		result.approximate = a.approximate;
		result.property_available = a.property_available;
		result.geojson = point(a.point);
	}
	const area = object(await app('reference_address_area', { geojson: result.geojson }));
	result.addresspoint_geom = text(area.point_7844) || null;
	result.community = text(area.community);
	result.kyng = text(area.kyng);
	result.status =
		area.eligible === true && !result.approximate && result.principaladdresssiteoid !== null
			? 200
			: 404;
	result.reason = result.approximate
		? 'approximate'
		: result.status === 200
			? undefined
			: 'ineligible';
	result.geocoder_result = {
		formattedAddress: `${result.validaddressstreet} ${result.validaddresssuburb} ${result.validaddresspostcode}`,
		matchType: 'exact',
		cadastralIdentifier: result.address?.lot_id ?? null
	};
	return result;
}

/** ST_Union in the reference API collapses singleton multi geometries. */
function multi(value: unknown, single: string, multiple: string): ObjectValue | null {
	if (value === null || value === undefined) return null;
	const geometry = object(value);
	if (!Array.isArray(geometry.coordinates)) throw new ReferenceError('Invalid access geometry.');
	if (geometry.type === single) return { type: multiple, coordinates: [geometry.coordinates] };
	if (geometry.type !== multiple) throw new ReferenceError('Invalid access geometry.');
	return geometry;
}

/** Fetch one consistent release; never stitch geometries from different deliveries. */
export async function propertySnapshot(
	validated: ValidatedAddress,
	reference: Rpc
): Promise<ObjectValue> {
	if (validated.status !== 200)
		throw new ReferenceError('This address is not eligible for registration.', 400);
	if (!validated.validaddresspostcode)
		throw new ReferenceError(
			'This address has no postcode. Please contact the site administrator.',
			409
		);
	let a = validated.address;
	if (!a) {
		const match = object(
			await reference('match_address', {
				street: validated.validaddressstreet,
				locality: validated.validaddresssuburb
			})
		);
		if (match.matched === true) a = object(match.address);
	}
	if (
		!a ||
		identifier(a.principaladdresssiteoid) !== validated.principaladdresssiteoid ||
		!identifier(a.propid) ||
		a.property_available !== true ||
		a.approximate !== false
	) {
		throw new ReferenceError(
			'A property boundary is unavailable for this address. Please contact the site administrator.',
			409
		);
	}
	const window = object(
		await reference('release_changes', { since_release: a.release_id, max_results: 1 })
	);
	const fresh = object(await reference('address', { p_pid: a.pid }));
	if (
		window.reset_required !== false ||
		!identifier(window.current_delivery) ||
		fresh.pid !== a.pid ||
		fresh.approximate !== false ||
		fresh.property_available !== true ||
		fresh.label !== a.label ||
		fresh.propid !== a.propid ||
		fresh.principaladdresssiteoid !== a.principaladdresssiteoid ||
		fresh.release_id !== a.release_id ||
		JSON.stringify(fresh.point) !== JSON.stringify(a.point)
	) {
		throw new ReferenceError('Reference data changed. Please validate the address again.', 409);
	}
	a = fresh;
	const property = object(await reference('property', { p_propid: a.propid }));
	const accessValue = await reference('access_points', {
		p_principaladdresssiteoid: a.principaladdresssiteoid
	});
	const access = accessValue === null ? null : object(accessValue);
	const after = object(
		await reference('release_changes', { since_release: a.release_id, max_results: 1 })
	);
	const current = await reference('current_release', {});
	const release = Array.isArray(current) && current.length === 1 ? object(current[0]) : null;
	if (
		after.reset_required !== false ||
		after.current_delivery !== window.current_delivery ||
		property.propid !== a.propid ||
		(access && access.principaladdresssiteoid !== a.principaladdresssiteoid) ||
		!text(a.release_id) ||
		property.release_id !== a.release_id ||
		(access && access.release_id !== a.release_id) ||
		release?.release_id !== a.release_id
	) {
		throw new ReferenceError(
			'Reference data changed during registration. Please validate the address again.',
			409
		);
	}
	const geometry = object(property.geometry);
	if (
		!['Polygon', 'MultiPolygon'].includes(text(geometry.type)) ||
		!Array.isArray(property.cadids)
	) {
		throw new ReferenceError('The property service returned an invalid boundary.');
	}
	return {
		source: validated.found_in_custom ? 'custom_address' : 'reference',
		custom_address_id: validated.custom_address_id,
		principaladdresssiteoid: validated.principaladdresssiteoid,
		propid: a.propid,
		gnaf_pid: a.pid,
		address_site_pid: a.address_site_pid,
		cadids: property.cadids,
		release_id: a.release_id,
		delivery_id: window.current_delivery,
		street: validated.validaddressstreet,
		locality: validated.validaddresssuburb,
		postcode: validated.validaddresspostcode,
		search_street: validated.searchaddressstreet,
		search_locality: validated.searchaddresssuburb,
		point: validated.geojson,
		property: geometry,
		access_points: multi(access?.points, 'Point', 'MultiPoint'),
		access_ways: multi(access?.ways, 'LineString', 'MultiLineString')
	};
}
