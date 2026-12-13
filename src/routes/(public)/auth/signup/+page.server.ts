import { AuthApiError } from '@supabase/supabase-js';
import { fail, isRedirect, redirect, type Actions } from '@sveltejs/kit';
import { isEmailAllowed } from '$lib/server/auth/dev-config';

import {
	validationResult,
	snapshot,
	registrationClient,
	ReferenceError
} from '$lib/server/reference';
import type { ValidatedAddress } from '$lib/server/reference/workflow';
import { logSignUpSignInError } from '$lib/server/errorLogging';
import { SITE_URL } from '$lib/constants';

interface ValidateActionResponse {
	success: boolean;
	message?: string;
	data?: AddressValidationResponse;
	errors?: {
		streetaddress?: string;
		suburb?: string;
	};
}

type AddressValidationResponse = ValidatedAddress;

export const actions = {
	validate: async ({ request, locals: { supabase } }): Promise<ValidateActionResponse> => {
		const formData = await request.formData();
		const searchaddressstreet = String(formData.get('streetaddress')).trim().toUpperCase();
		const searchaddresssuburb = String(formData.get('suburb')).trim().toUpperCase();
		const clientIp =
			request.headers.get('x-forwarded-for') || request.headers.get('x-real-ip') || 'unknown';
		const userAgent = request.headers.get('user-agent') || 'unknown';

		const { data: validationData, error: validationError } = await validationResult(
			supabase,
			searchaddressstreet,
			searchaddresssuburb
		);

		if (validationError) {
			console.error('validationError', validationError);
			await logSignUpSignInError(supabase, {
				errorType: 'VALIDATION_ERROR',
				errorMessage: validationError.message,
				errorDetails: validationError,
				clientIp,
				userAgent,
				status: Number(validationError?.code) || 500,
				metadata: { searchaddressstreet, searchaddresssuburb },
				table: 'address_validation_errors'
			});
			return {
				success: false,
				message: validationError.message,
				errors: {
					streetaddress: searchaddressstreet,
					suburb: searchaddresssuburb
				}
			};
		}
		const apiData = validationData[0] as AddressValidationResponse;
		return {
			success: true,
			message: 'Address validated successfully',
			data: apiData
		};
	},

	signup: async ({ request, locals: { supabase } }) => {
		const formData = await request.formData();
		const clientIp =
			request.headers.get('x-forwarded-for') || request.headers.get('x-real-ip') || 'unknown';
		const userAgent = request.headers.get('user-agent') || 'unknown';
		const email = formData.get('email')?.toString();
		const password = formData.get('password')?.toString();
		const apiDataJson = formData.get('apiDatajson')?.toString() ?? '{}';
		let userMetadata: AddressValidationResponse;
		try {
			userMetadata = JSON.parse(apiDataJson);
			if (
				!userMetadata ||
				typeof userMetadata.searchaddressstreet !== 'string' ||
				typeof userMetadata.searchaddresssuburb !== 'string'
			)
				throw new Error('Invalid address');
		} catch {
			return fail(400, { success: false, message: 'Please validate your address again.' });
		}
		let redirectType = 'signup';
		try {
			if (!email || !password) {
				await logSignUpSignInError(supabase, {
					errorType: 'VALIDATION_ERROR',
					errorMessage: 'Email and password are required',
					errorDetails: null,
					clientIp,
					userAgent,
					status: 400,
					metadata: { email: email || 'not_provided', userMetadata },
					table: 'signup_errors'
				});
				return fail(400, {
					success: false,
					message: 'Email and password are required',
					data: userMetadata
				});
			}

			const allowed = await isEmailAllowed(email);

			if (!allowed) {
				await logSignUpSignInError(supabase, {
					errorType: 'EMAIL_NOT_ALLOWED',
					errorMessage: 'Email not in allowed list',
					errorDetails: null,
					clientIp,
					userAgent,
					status: 403,
					metadata: { email, userMetadata },
					table: 'signup_errors'
				});
				throw redirect(303, '/auth/redirect/email-not-allowed');
			}

			// Revalidate submitted text. Browser-posted IDs, community and geometry are ignored.
			const registration = await snapshot(
				supabase,
				userMetadata.searchaddressstreet,
				userMetadata.searchaddresssuburb
			);
			userMetadata = registration.address;
			const { data: ticket, error: ticketError } = await registrationClient().rpc(
				'prepare_reference_registration',
				{
					p_email: email,
					p_snapshot: registration.snapshot
				}
			);
			if (ticketError || !ticket)
				throw new ReferenceError('Registration is temporarily unavailable.');

			const { data: signupData, error: signUpError } = await supabase.auth.signUp({
				email,
				password,
				options: {
					data: { reference_registration_token: ticket },
					emailRedirectTo: `${SITE_URL}/auth/redirect/signup/personal-profile-form/`
				}
			});
			if (signUpError) {
				console.error('signUpError', signUpError);
				if (signUpError instanceof AuthApiError && signUpError.status === 400) {
					await logSignUpSignInError(supabase, {
						errorType: 'AUTH_ERROR',
						errorMessage: signUpError.message,
						errorDetails: signUpError,
						clientIp,
						userAgent,
						status: 400,
						metadata: { email, userMetadata },
						table: 'signup_errors'
					});
					return fail(400, {
						success: false,
						message: 'Invalid email or password',
						data: userMetadata
					});
				}
				await logSignUpSignInError(supabase, {
					errorType: 'SERVER_ERROR',
					errorMessage: signUpError.message,
					errorDetails: signUpError,
					clientIp,
					userAgent,
					status: 500,
					metadata: { email, userMetadata },
					table: 'signup_errors'
				});
				return fail(500, {
					success: false,
					message: 'Server error. Please try again later.',
					data: userMetadata
				});
			}
			if (signupData?.user?.identities?.length === 0) {
				await logSignUpSignInError(supabase, {
					errorType: 'EXISTING_USER',
					errorMessage: 'Email already exists',
					errorDetails: null,
					clientIp,
					userAgent,
					status: 409,
					metadata: { email, userMetadata },
					table: 'signup_errors'
				});
				redirectType = 'emailExists';
			}
		} catch (err) {
			// redirect() throws a control-flow object; let SvelteKit handle it
			// instead of logging it as an unexpected error.
			if (isRedirect(err)) {
				throw err;
			}
			if (err instanceof ReferenceError) {
				return fail(err.status, { success: false, message: err.message, data: userMetadata });
			}
			const catchError = err as Error;
			await logSignUpSignInError(supabase, {
				errorType: 'UNEXPECTED_ERROR',
				errorMessage: catchError.message,
				errorDetails: { stack: catchError.stack },
				clientIp,
				userAgent,
				status: 500,
				metadata: {
					email: formData.get('email')?.toString() || 'unknown',
					searchaddressstreet: userMetadata.searchaddressstreet,
					searchaddresssuburb: userMetadata.searchaddresssuburb
				},
				table: 'signup_errors'
			});
			return fail(500, {
				success: false,
				message: 'Server error. Please try again later.',
				data: userMetadata
			});
		}
		throw redirect(303, `/auth/redirect/signup/respond/?redirectType=${redirectType}`);
	}
} satisfies Actions;
