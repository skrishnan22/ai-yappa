import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FETCH_TIMEOUT_MS, postProviderJson, SEARCH_TIMEOUT_MS } from './client.ts';
import { createExaProvider } from './exa.ts';
import { createParallelProvider } from './parallel.ts';
import { createWebSearchRouter } from './router.ts';
import type { ProviderId } from './types.ts';

type Behavior =
	| 'hang'
	| 'hang-ignoring-signal'
	| 'stall-body'
	| { okAfterMs: number }
	| { status: number };

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

describe('web search deadlines', () => {
	test('a hung primary fails over within the search deadline and cools briefly', async () => {
		const { router, calls, cooldown } = setup({ exa: 'hang', parallel: { okAfterMs: 100 } });
		const settled = track(router.search({ query: 'q', maxResults: 5 }));

		await vi.advanceTimersByTimeAsync(SEARCH_TIMEOUT_MS - 1);
		expect(settled.done).toBe(false);
		expect(calls).toEqual(['exa']);

		await vi.advanceTimersByTimeAsync(101);
		await expect(settled.promise).resolves.toMatchObject({ provider: 'parallel' });
		expect(calls).toEqual(['exa', 'parallel']);
		expect(cooldown.get('exa')).toBe(Date.now() - 100 + 60_000);
	});

	test('a provider that ignores the abort signal still fails over at the deadline', async () => {
		const { router } = setup({ exa: 'hang-ignoring-signal', parallel: { okAfterMs: 0 } });
		const settled = track(router.search({ query: 'q', maxResults: 5 }));

		await vi.advanceTimersByTimeAsync(SEARCH_TIMEOUT_MS);
		await expect(settled.promise).resolves.toMatchObject({ provider: 'parallel' });
	});

	test('a body that stalls after headers counts against the deadline', async () => {
		const { router } = setup({ exa: 'stall-body', parallel: { okAfterMs: 0 } });
		const settled = track(router.search({ query: 'q', maxResults: 5 }));

		await vi.advanceTimersByTimeAsync(SEARCH_TIMEOUT_MS);
		await expect(settled.promise).resolves.toMatchObject({ provider: 'parallel' });
	});

	test('both hung gives a clear error within twice the deadline', async () => {
		const { router } = setup({ exa: 'hang', parallel: 'hang' });
		const settled = track(router.search({ query: 'q', maxResults: 5 }));

		await vi.advanceTimersByTimeAsync(2 * SEARCH_TIMEOUT_MS);
		await expect(settled.promise).rejects.toThrow(
			`web_search failed for all providers: exa: exa timed out after ${SEARCH_TIMEOUT_MS} ms; parallel: parallel timed out after ${SEARCH_TIMEOUT_MS} ms`,
		);
	});

	test('slow but under the deadline still succeeds on the primary', async () => {
		const { router, calls, cooldown } = setup({
			exa: { okAfterMs: SEARCH_TIMEOUT_MS - 50 },
			parallel: { okAfterMs: 0 },
		});

		const settled = track(router.search({ query: 'q', maxResults: 5 }));

		await vi.advanceTimersByTimeAsync(SEARCH_TIMEOUT_MS - 50);
		await expect(settled.promise).resolves.toMatchObject({ provider: 'exa' });
		expect(calls).toEqual(['exa']);
		expect(cooldown.size).toBe(0);
	});

	test('page fetch gets the longer deadline', async () => {
		const { router, calls } = setup({
			exa: { okAfterMs: FETCH_TIMEOUT_MS - 50 },
			parallel: { okAfterMs: 0 },
		});

		const settled = track(router.fetch({ urls: ['https://example.com'] }));

		await vi.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS - 50);
		await expect(settled.promise).resolves.toMatchObject({ provider: 'exa' });
		expect(calls).toEqual(['exa']);
	});

	test('a hung page fetch fails over at the fetch deadline, not before', async () => {
		const { router, calls } = setup({ exa: 'hang', parallel: { okAfterMs: 0 } });
		const settled = track(router.fetch({ urls: ['https://example.com'] }));

		await vi.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS - 1);
		expect(settled.done).toBe(false);
		expect(calls).toEqual(['exa']);

		await vi.advanceTimersByTimeAsync(1);
		await expect(settled.promise).resolves.toMatchObject({ provider: 'parallel' });
		expect(calls).toEqual(['exa', 'parallel']);
	});

	test('a cancelled tool call aborts the request without failover or cooldown', async () => {
		const { router, calls, cooldown, signals } = setup({ exa: 'hang', parallel: { okAfterMs: 0 } });
		const controller = new AbortController();

		const settled = track(
			router.search({ query: 'q', maxResults: 5 }, { signal: controller.signal }),
		);

		await vi.advanceTimersByTimeAsync(1_000);
		controller.abort();
		await expect(settled.promise).rejects.toThrow('web_search cancelled');
		expect(signals[0]?.aborted).toBe(true);
		expect(calls).toEqual(['exa']);
		expect(cooldown.size).toBe(0);
	});

	test('an already-aborted signal sends no request', async () => {
		const fetchImpl = vi.fn<typeof fetch>();
		const controller = new AbortController();
		controller.abort();

		await expect(
			postProviderJson({
				provider: 'exa',
				url: 'https://api.exa.ai/search',
				apiKey: 'k',
				body: {},
				timeoutMs: SEARCH_TIMEOUT_MS,
				signal: controller.signal,
				fetchImpl,
			}),
		).rejects.toThrow('exa request cancelled');
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	test('a connection dropped mid-body fails over instead of escaping the router', async () => {
		const exaFetch = vi.fn<typeof fetch>(async () => {
			const body = new ReadableStream({
				start(controller) {
					controller.enqueue(new TextEncoder().encode('{"results":['));
					controller.error(new TypeError('terminated'));
				},
			});

			return new Response(body, { status: 200 });
		});

		const router = createWebSearchRouter({
			providers: [
				createExaProvider({ apiKey: 'a', fetchImpl: exaFetch }),
				createParallelProvider({ apiKey: 'b', fetchImpl: respondAfter(0) }),
			],
			cooldown: new Map(),
		});

		await expect(router.search({ query: 'q', maxResults: 5 })).resolves.toMatchObject({
			provider: 'parallel',
		});
	});

	test('a late timeout does not shorten a longer cooldown set by a concurrent call', async () => {
		const { router, cooldown } = setup({
			exa: ['hang', { status: 401 }],
			parallel: { okAfterMs: 0 },
		});

		const first = track(router.search({ query: 'a', maxResults: 5 }));

		await vi.advanceTimersByTimeAsync(500);
		const keyRejectedAt = Date.now();

		await expect(router.search({ query: 'b', maxResults: 5 })).resolves.toMatchObject({
			provider: 'parallel',
		});
		expect(cooldown.get('exa')).toBe(keyRejectedAt + 60 * 60 * 1000);

		await vi.advanceTimersByTimeAsync(SEARCH_TIMEOUT_MS);
		await expect(first.promise).resolves.toMatchObject({ provider: 'parallel' });
		expect(cooldown.get('exa')).toBe(keyRejectedAt + 60 * 60 * 1000);
	});

	test('a success on one endpoint does not clear a timeout cooldown from the other', async () => {
		const { router, cooldown, calls } = setup({
			exa: ['hang', { okAfterMs: SEARCH_TIMEOUT_MS - 1_000 }],
			parallel: { okAfterMs: 0 },
		});

		const hungFetch = track(router.fetch({ urls: ['https://example.com/a'] }));

		await vi.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS - 5_000);
		const slowSearch = track(router.search({ query: 'q', maxResults: 5 }));

		await vi.advanceTimersByTimeAsync(5_000);
		await expect(hungFetch.promise).resolves.toMatchObject({ provider: 'parallel' });
		await vi.advanceTimersByTimeAsync(SEARCH_TIMEOUT_MS);
		await expect(slowSearch.promise).resolves.toMatchObject({ provider: 'exa' });
		expect(cooldown.has('exa')).toBe(true);

		const nextFetch = track(router.fetch({ urls: ['https://example.com/b'] }));

		await vi.advanceTimersByTimeAsync(0);
		await expect(nextFetch.promise).resolves.toMatchObject({ provider: 'parallel' });
		expect(calls).toEqual(['exa', 'exa', 'parallel', 'parallel']);
	});
});

function setup(behaviors: Record<ProviderId, Behavior | Behavior[]>) {
	const calls: ProviderId[] = [];
	const signals: Array<AbortSignal | undefined> = [];
	const cooldown = new Map<ProviderId, number>();

	const stub = (id: ProviderId): typeof fetch =>
		vi.fn<typeof fetch>(async (_url, init) => {
			calls.push(id);
			signals.push(init?.signal ?? undefined);
			const planned = behaviors[id];

			const behavior = Array.isArray(planned)
				? (planned[calls.filter((call) => call === id).length - 1] ?? 'hang')
				: planned;

			if (behavior === 'hang-ignoring-signal') return new Promise<Response>(() => {});

			if (behavior === 'hang') {
				return new Promise<Response>((_, reject) => {
					init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
				});
			}

			if (behavior === 'stall-body') {
				return new Response(new ReadableStream({ start() {} }), { status: 200 });
			}

			if ('status' in behavior) return new Response('{}', { status: behavior.status });

			return respondAfter(behavior.okAfterMs)(_url, init);
		});

	const router = createWebSearchRouter({
		providers: [
			createExaProvider({ apiKey: 'a', fetchImpl: stub('exa') }),
			createParallelProvider({ apiKey: 'b', fetchImpl: stub('parallel') }),
		],
		cooldown,
	});

	return { router, calls, cooldown, signals };
}

function respondAfter(ms: number): typeof fetch {
	return async () => {
		if (ms) await new Promise((resolve) => setTimeout(resolve, ms));

		return Response.json({ results: [] });
	};
}

/** Observe settlement without leaving an unhandled rejection while timers advance. */
function track<T>(promise: Promise<T>) {
	const state = { done: false, promise };
	promise.then(
		() => (state.done = true),
		() => (state.done = true),
	);

	return state;
}
