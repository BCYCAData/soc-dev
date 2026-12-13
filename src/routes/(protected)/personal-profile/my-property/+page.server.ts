import {
	validationResult,
	snapshot,
	registrationClient,
	ReferenceError
} from '$lib/server/reference';
import { fail } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';

interface PropertyProfile {
	id: string;
	property_address_street: string;
	property_address_suburb: string;
	property_address_postcode: string;
	linked_users: string[];
}

export const load: PageServerLoad = async ({ locals: { supabase }, parent }) => {
	const parentData = await parent();
	const propertyIds = parentData.propertyIds;
	const propertyProfiles = parentData.userProfile.property_profile;

	const { data: properties, error } = await supabase
		.from('property_profile')
		.select('id, property_address_street, property_address_suburb, property_address_postcode')
		.in('id', propertyIds);

	if (error) {
		throw error;
	}

	const propertiesWithLinkedUsers = properties.map(
		(property: Omit<PropertyProfile, 'linked_users'>) => {
			const matchingProfile = propertyProfiles.find(
				(profile: PropertyProfile) => profile.id === property.id
			);
			return {
				...property,
				linked_users: matchingProfile?.linked_users || []
			};
		}
	);

	return {
		properties: propertiesWithLinkedUsers
	};
};

export const actions: Actions = {
	validate: async ({ request, locals: { supabase } }) => {
		const formData = await request.formData();
		const searchaddressstreet = String(formData.get('streetaddress')).toUpperCase();
		const searchaddresssuburb = String(formData.get('suburb')).toUpperCase();

		try {
			const { data: validationData, error: validationError } = await validationResult(
				supabase,
				searchaddressstreet,
				searchaddresssuburb
			);

			if (validationError) {
				return fail(400, {
					success: false,
					message: validationError.message
				});
			}

			if (!validationData) {
				return fail(404, {
					success: false,
					message: 'Address not found'
				});
			}

			return {
				success: true,
				message: 'Address validated successfully',
				data: validationData
			};
		} catch {
			return fail(500, {
				success: false,
				message: 'Network or server error occurred'
			});
		}
	},
	addproperty: async ({ request, locals: { supabase } }) => {
		const {
			data: { user }
		} = await supabase.auth.getUser();
		if (!user) {
			return fail(401, { success: false, message: 'Authentication required' });
		}
		const formData = await request.formData();
		let result;
		try {
			const registration = await snapshot(
				supabase,
				formData.get('streetaddress'),
				formData.get('suburb')
			);
			result = await registrationClient().rpc('create_property_for_user', {
				user_id: user.id,
				p_snapshot: registration.snapshot
			});
		} catch (cause) {
			return fail(cause instanceof ReferenceError ? cause.status : 503, {
				success: false,
				message:
					cause instanceof ReferenceError
						? cause.message
						: 'Property registration is temporarily unavailable.'
			});
		}
		const { error } = result;

		if (error) {
			console.error('error', error);
			return fail(400, {
				success: false,
				message: 'Failed to add property'
			});
		}

		return {
			success: true,
			message: 'Property added successfully'
		};
	}
};
