<script lang="ts">
	/* eslint-disable @typescript-eslint/no-explicit-any -- dynamic form/table/API/map data */
	import { enhance } from '$app/forms';
	import { tick } from 'svelte';
	import Spinner from '$components/page/Spinner.svelte';

	interface Props {
		onValidatedAddress: (validatedData: any) => void;
	}

	let { onValidatedAddress }: Props = $props();
	let address = $state('');
	let suburb = $state('');
	let validationResult: any = $state(null);
	let isLoading = $state(false);
	let error = $state('');
	let errorSummary: HTMLDivElement;
	let successMessage = $state('');
	let touched = $state(false);

	const addressError = $derived(
		touched && !address.trim() ? 'Street address is required' : undefined
	);
	const suburbError = $derived(touched && !suburb.trim() ? 'Suburb is required' : undefined);

	function handleInputChange() {
		onValidatedAddress(null);
		successMessage = '';
		touched = true;
	}

	async function handleValidation(result: any) {
		const rows = result.type === 'success' ? result.data?.validatedAddressData : null;
		const data = rows?.[0];
		if (data?.status === 200) {
			validationResult = rows;
			successMessage = data.found_in_custom
				? 'Address found in curated addresses'
				: 'Exact address match found';
			onValidatedAddress(rows);
			error = '';
		} else {
			error =
				result.data?.message && result.type === 'failure'
					? result.data.message
					: data?.status === 404
						? 'This address is not eligible for registration in a service community.'
						: data?.status === 403
							? 'No unique exact address match was found.'
							: 'Address validation is temporarily unavailable. Please try again.';
			validationResult = null;
			successMessage = '';
			onValidatedAddress(null);
			await tick();
			errorSummary?.focus();
		}
	}
</script>

<form
	method="POST"
	action="?/validateAddress"
	use:enhance={() => {
		isLoading = true;
		error = '';
		successMessage = '';

		return async ({ result }) => {
			try {
				await handleValidation(result);
			} finally {
				isLoading = false;
			}
		};
	}}
>
	<div class="flex items-end gap-4">
		<div class="form-group flex-1">
			<label for="address" class="label">Street Address</label>
			<input
				type="text"
				name="address"
				minlength="3"
				maxlength="250"
				id="address"
				bind:value={address}
				oninput={handleInputChange}
				class="input w-full pl-2 text-lg"
				class:border-error-500={!!addressError}
				aria-invalid={!!addressError}
				aria-describedby={addressError ? 'address-error' : undefined}
				required
			/>
			{#if addressError}
				<span id="address-error" class="text-error-500 mt-1 block text-sm" role="alert">
					{addressError}
				</span>
			{/if}
		</div>

		<div class="form-group" style="width: 200px">
			<label for="suburb" class="label">Suburb</label>
			<input
				type="text"
				name="suburb"
				maxlength="100"
				id="suburb"
				bind:value={suburb}
				oninput={handleInputChange}
				class="input w-full pl-2 text-lg"
				class:border-error-500={!!suburbError}
				aria-invalid={!!suburbError}
				aria-describedby={suburbError ? 'suburb-error' : undefined}
				required
			/>
			{#if suburbError}
				<span id="suburb-error" class="text-error-500 mt-1 block text-sm" role="alert">
					{suburbError}
				</span>
			{/if}
		</div>

		<button
			type="submit"
			class="btn preset-filled-tertiary-500 disabled:cursor-not-allowed disabled:opacity-50"
			disabled={isLoading}
			aria-busy={isLoading}
		>
			{#if isLoading}
				<span class="flex items-center gap-2">
					<Spinner size="16" />
					Validating...
				</span>
			{:else}
				Validate Address
			{/if}
		</button>
	</div>

	<div bind:this={errorSummary} tabindex="-1" role="status" aria-live="polite" aria-atomic="true">
		{#if error}
			<div class="bg-error-500/20 text-error-800 mt-1 rounded p-2">
				{error}
			</div>
		{/if}
	</div>

	{#if successMessage}
		<div class="bg-success-500/20 text-success-800 mt-1 rounded p-2" role="status">
			{successMessage}
		</div>
	{/if}

	{#if validationResult}
		<div class="mt-1">
			<h3 class="text-lg font-semibold">Validation Result:</h3>
		</div>
	{/if}
</form>
