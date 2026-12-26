import { createExaProvider } from './exa.ts';
import { createParallelProvider } from './parallel.ts';
import {
	ProviderUnavailableError,
	type FetchInput,
	type ProviderId,
	type RequestOptions,
	type SearchInput,
	type WebSearchProvider,
} from './types.ts';

export type WebSearchEnv = {
	readonly [key: string]: string | undefined;
};

/** Process-local cooldown shared by Coworker conversations in this isolate. */
const sharedCooldown = new Map<ProviderId, number>();

/** Build adapters for whichever API keys are present. */
export function resolveWebSearchProviders(env: WebSearchEnv): WebSearchProvider[] {
	const providers: WebSearchProvider[] = [];
	const exaKey = env.EXA_API_KEY?.trim();
	const parallelKey = env.PARALLEL_API_KEY?.trim();

	if (exaKey) {
		providers.push(createExaProvider({ apiKey: exaKey }));
	}

	if (parallelKey) {
		providers.push(createParallelProvider({ apiKey: parallelKey }));
	}

	return providers;
}

/**
 * Search/fetch providers in the supplied order, cooling unavailable providers.
 * A missed deadline counts as unavailable, so a hung provider fails over.
 * Terminal failures and caller aborts throw so Flue records a model-visible tool error.
 */
export function createWebSearchRouter({
	providers,
	now = Date.now,
	cooldown = sharedCooldown,
}: {
	providers: readonly WebSearchProvider[];
	now?: () => number;
	/** Tests inject an isolated map. */
	cooldown?: Map<ProviderId, number>;
}) {
	async function withProviderFallback<T>(
		operation: 'search' | 'fetch',
		signal: AbortSignal | undefined,
		execute: (provider: WebSearchProvider) => Promise<T>,
	): Promise<T> {
		if (providers.length === 0) {
			throw new Error('No web search providers configured (set EXA_API_KEY or PARALLEL_API_KEY)');
		}

		const failures: string[] = [];

		for (const provider of providers) {
			if (signal?.aborted) throw new Error(`web_${operation} cancelled`, { cause: signal.reason });

			const unavailableUntil = cooldown.get(provider.id);

			if (unavailableUntil && unavailableUntil > now()) {
				failures.push(`${provider.id}: cooling until ${new Date(unavailableUntil).toISOString()}`);
				continue;
			}

			cooldown.delete(provider.id);

			try {
				const result = await execute(provider);

				return result;
			} catch (error) {
				if (signal?.aborted) throw new Error(`web_${operation} cancelled`, { cause: error });

				if (error instanceof ProviderUnavailableError) {
					// Only extend: a late timeout must not shorten a concurrent call's longer cooldown.
					cooldown.set(
						provider.id,
						Math.max(cooldown.get(provider.id) ?? 0, now() + error.cooldownMs),
					);
					failures.push(`${provider.id}: ${error.message}`);
					continue;
				}

				if (error instanceof Error) throw error;

				throw new Error(`${operation} failed`, { cause: error });
			}
		}

		throw new Error(
			`web_${operation} failed for all providers: ${failures.join('; ') || 'none available'}`,
		);
	}

	return {
		search: (input: SearchInput, { signal }: RequestOptions = {}) =>
			withProviderFallback('search', signal, (provider) => provider.search(input, { signal })),
		fetch: (input: FetchInput, { signal }: RequestOptions = {}) =>
			withProviderFallback('fetch', signal, (provider) => provider.fetch(input, { signal })),
	};
}
