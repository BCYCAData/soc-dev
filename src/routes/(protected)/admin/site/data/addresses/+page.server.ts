import { error, fail, type Actions } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { validationResult } from '$lib/server/reference';
import { PERMISSIONS } from '$lib/constants/permissions';
import { hasPermission } from '$lib/server/permissions';

export const load: PageServerLoad = async ({ locals }) => {
	const { data: customAddresses, error: customAddressesError } = await locals.supabase
		.from('custom_address')
		.select('*');

	if (customAddressesError) {
		throw error(500, 'Failed to load data');
	}

	return { customAddresses };
};

export const actions: Actions = {
	validateAddress: async ({ request, locals: { supabase, permissions } }) => {
		if (!hasPermission(permissions, PERMISSIONS.ADMIN_SITE_DATA_ADDRESSES)) {
			return fail(403, {
				success: false,
				message: 'Insufficient permissions to validate addresses'
			});
		}
		const formData = await request.formData();
		const address = formData.get('address');
		const suburb = formData.get('suburb');
		const { data: validatedAddressData, error: validatedAddressDataError } = await validationResult(
			supabase,
			address,
			suburb
		);

		if (validatedAddressDataError) {
			console.error('validatedAddressDataError', validatedAddressDataError);

			return fail(400, {
				success: false,
				message: validatedAddressDataError.message
			});
		}
		return {
			success: true,
			message: 'Address validated successfully',
			data: validatedAddressData,
			validatedAddressData
		};
	},

	checkGNAFAddress: async ({ request, locals: { supabase, permissions } }) => {
		if (!hasPermission(permissions, PERMISSIONS.ADMIN_SITE_DATA_ADDRESSES)) {
			return fail(403, {
				success: false,
				message: 'Insufficient permissions to check addresses'
			});
		}
		const formData = await request.formData();
		const { data: checked, error: checkedAddressError } = await validationResult(
			supabase,
			[formData.get('number'), formData.get('street'), formData.get('streetType')].join(' '),
			formData.get('locality')
		);
		const checkedAddressData = checked
			? {
					is_match: checked[0].address !== null && !checked[0].approximate,
					geojson: { ...checked[0].geocoder_result, geometry: checked[0].geojson }
				}
			: null;

		if (checkedAddressError) {
			return fail(400, {
				success: false,
				message: 'Failed to check address'
			});
		}

		return {
			success: true,
			message: 'Address checked successfully',
			data: checkedAddressData
		};
	},
	upsertAddress: async ({ request, locals: { supabase, permissions } }) => {
		if (!hasPermission(permissions, PERMISSIONS.ADMIN_SITE_DATA_ADDRESSES)) {
			return fail(403, {
				success: false,
				message: 'Insufficient permissions to add addresses'
			});
		}
		const formData = await request.formData();
		const { data: validated, error: validationError } = await validationResult(
			supabase,
			formData.get('address'),
			formData.get('suburb')
		);
		if (validationError) return fail(503, { success: false, message: validationError.message });
		const address = validated[0];
		if (address.status !== 200 || !address.addresspoint_geom) {
			return fail(400, {
				success: false,
				message: 'Please validate an eligible address before saving.'
			});
		}
		const addressData = {
			address: `${address.validaddressstreet} ${address.validaddresssuburb}`,
			community: address.community,
			principaladdresssiteoid: address.principaladdresssiteoid,
			kyng: address.kyng,
			suburb: address.validaddresssuburb,
			postcode: address.validaddresspostcode,
			addresspoint_geom: address.addresspoint_geom
		};

		const id = formData.get('id');
		if (id) {
			// Update existing address
			const { data: updatedAddressData, error: updateAddressDataError } = await supabase
				.from('custom_address')
				.update(addressData)
				.eq('id', id);
			if (updateAddressDataError) {
				console.error('validatedAddressDataError', updateAddressDataError);
				return fail(400, {
					success: false,
					message: 'Failed to update address'
				});
			}
			return {
				success: true,
				message: 'Address updated successfully',
				data: updatedAddressData
			};
		} else {
			// Insert new address
			const { data: insertedAddressData, error: insertAddressDataError } = await supabase
				.from('custom_address')
				.insert(addressData);
			if (insertAddressDataError) {
				console.error('insertAddressDataError', insertAddressDataError);
				return fail(400, {
					success: false,
					message: 'Failed to add address'
				});
			}
			return {
				success: true,
				message: 'Address added successfully',
				data: insertedAddressData
			};
		}
	}
};
