/** Read-only client for the separate reference project. No app-user JWT is forwarded. */
export type Rpc = (name: string, args: Record<string, unknown>) => Promise<unknown>;
export type ObjectValue = Record<string, unknown>;

export class ReferenceError extends Error {
	status: number;
	constructor(message: string, status = 503) {
		super(message);
		this.name = 'ReferenceError';
		this.status = status;
	}
}

export function object(value: unknown): ObjectValue {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new ReferenceError('The address service returned an invalid response.');
	}
	return value as ObjectValue;
}

export function point(value: unknown): ObjectValue {
	const p = object(value);
	const c = p.coordinates;
	if (
		p.type !== 'Point' ||
		!Array.isArray(c) ||
		c.length !== 2 ||
		!c.every((v) => typeof v === 'number' && Number.isFinite(v)) ||
		Math.abs(c[0]) > 180 ||
		Math.abs(c[1]) > 90
	) {
		throw new ReferenceError('The address service returned an invalid location.');
	}
	return p;
}

export function referenceClient(
	url: string | undefined,
	key: string | undefined,
	request: typeof fetch = fetch
): Rpc {
	return async (name, args) => {
		if (!url || !key) throw new ReferenceError('Address validation is temporarily unavailable.');
		let response: Response;
		try {
			response = await request(new URL(`/rest/v1/rpc/${name}`, url), {
				method: 'POST',
				headers: { apikey: key, 'Content-Type': 'application/json', 'Content-Profile': 'ref_api' },
				body: JSON.stringify(args),
				cache: 'no-store',
				signal: AbortSignal.timeout(10_000)
			});
		} catch {
			throw new ReferenceError('The address service is unavailable. Please try again.');
		}
		if (!response.ok)
			throw new ReferenceError('The address service is unavailable. Please try again.');
		try {
			return await response.json();
		} catch {
			throw new ReferenceError('The address service returned an invalid response.');
		}
	};
}
