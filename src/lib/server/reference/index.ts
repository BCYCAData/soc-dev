import { env } from '$env/dynamic/private';
import { PUBLIC_SUPABASE_URL } from '$env/static/public';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Database, Json } from '$lib/db.types';
import { referenceClient, ReferenceError, type Rpc } from './client';
import { validateAddress, propertySnapshot } from './workflow';

export { ReferenceError } from './client';

export function appRpc(supabase: SupabaseClient<Database>): Rpc {
	return async (name, args) => {
		const { data, error } = await supabase.rpc(
			name as keyof Database['public']['Functions'],
			args as never
		);
		if (error) throw new ReferenceError('Address validation is temporarily unavailable.');
		return data;
	};
}

export function referenceRpc(): Rpc {
	return referenceClient(env.REFERENCE_SUPABASE_URL, env.REFERENCE_SUPABASE_ANON_KEY);
}

export function registrationClient() {
	if (!env.PRIVATE_SUPABASE_SERVICE_ROLE_KEY) {
		throw new ReferenceError('Property registration is temporarily unavailable.');
	}
	return createClient<Database>(PUBLIC_SUPABASE_URL, env.PRIVATE_SUPABASE_SERVICE_ROLE_KEY, {
		auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
	});
}

export async function validate(
	supabase: SupabaseClient<Database>,
	street: unknown,
	locality: unknown
) {
	return validateAddress(appRpc(supabase), referenceRpc(), street, locality);
}

export async function snapshot(
	supabase: SupabaseClient<Database>,
	street: unknown,
	locality: unknown
) {
	const reference = referenceRpc();
	const address = await validateAddress(appRpc(supabase), reference, street, locality);
	return { address, snapshot: (await propertySnapshot(address, reference)) as Json };
}

/** Preserve the existing RPC-shaped action responses without exposing upstream errors. */
export async function validationResult(
	supabase: SupabaseClient<Database>,
	street: unknown,
	locality: unknown
) {
	try {
		return { data: [await validate(supabase, street, locality)], error: null } as const;
	} catch (cause) {
		const error =
			cause instanceof ReferenceError
				? cause
				: new ReferenceError('Address validation is temporarily unavailable.');
		return { data: null, error: { message: error.message, code: String(error.status) } } as const;
	}
}
