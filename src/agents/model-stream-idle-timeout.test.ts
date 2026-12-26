import { normalizeContext, type Api, type Model, type Provider } from '@earendil-works/pi-ai';
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
	idleTimeoutFetch,
	MODEL_STREAM_IDLE_TIMEOUT_MS as N,
	ModelStreamIdleTimeoutError,
} from './model-stream-idle-timeout.ts';
import { createOpenAICodexProvider, OPENAI_CODEX_MODEL_ID } from './openai-codex-route.ts';
import {
	OPENCODE_GO_DEFAULT_ID,
	openCodeGoModels,
	openCodeGoRouteProvider,
} from './opencode-go-catalog.ts';

// The transient-error test in Flue's isRetryableModelError
// (@flue/runtime dispatch chunk) that decides whether a turn is retried.
const FLUE_RETRYABLE = /timed? out|timeout/i;

const enc = new TextEncoder();

type Script = {
	/** [wait before the chunk in ms, chunk] */
	chunks?: [number, string][];
	/** What happens after the last chunk. `hang` never sends headers. */
	end?: 'close' | 'stall' | 'drop' | 'hang';
	/** Fail on abort with the signal's reason (undici) or a plain `AbortError`. */
	abortWith?: 'reason' | 'plain';
};

/**
 * A fetch whose body follows `script` on the (fake) clock. Like undici, an
 * abort rejects the pending response and errors the body synchronously,
 * inside the abort listener.
 */
function scriptedFetch({ chunks = [], end = 'close', abortWith = 'reason' }: Script) {
	const signals: AbortSignal[] = [];

	const fetch = vi.fn<typeof globalThis.fetch>((_input, init) => {
		const signal = init?.signal ?? new AbortController().signal;

		const failure = () =>
			abortWith === 'plain' ? new DOMException('aborted', 'AbortError') : signal.reason;

		let fail: (error: Error) => void = () => {};

		signals.push(signal);
		signal.addEventListener('abort', () => fail(failure()), { once: true });

		if (end === 'hang') {
			return new Promise<Response>((_, reject) => {
				fail = reject;
			});
		}

		let index = 0;
		let wake: () => void = () => {};

		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				fail = (error) => {
					controller.error(error);
					wake();
				};
			},
			async pull(controller) {
				const next = chunks[index++];

				if (next) {
					const [wait, chunk] = next;

					if (wait) {
						await new Promise<void>((resolve) => {
							wake = resolve;
							setTimeout(resolve, wait);
						});
					}

					if (!signal.aborted) controller.enqueue(enc.encode(chunk));
				} else if (end === 'close') {
					controller.close();
				} else if (end === 'drop') {
					controller.error(new TypeError('terminated'));
				} else {
					await new Promise<void>((resolve) => {
						wake = resolve;
					});
				}
			},
		});

		return Promise.resolve(
			new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
		);
	});

	return { fetch, signals };
}

async function readAll(response: Response) {
	const bytes = await response.arrayBuffer();

	return new TextDecoder().decode(bytes);
}

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

describe('idleTimeoutFetch', () => {
	test('passes a healthy stream through byte for byte', async () => {
		const inner = scriptedFetch({
			chunks: [
				[0, 'a'],
				[0, 'b'],
				[0, 'c'],
			],
		});

		const response = await idleTimeoutFetch({ fetch: inner.fetch })('https://x.test');

		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toBe('text/event-stream');
		await expect(readAll(response)).resolves.toBe('abc');
		expect(vi.getTimerCount()).toBe(0);
	});

	test('fails a stream that stalls after three chunks and aborts its connection', async () => {
		const inner = scriptedFetch({
			chunks: [
				[0, 'a'],
				[0, 'b'],
				[0, 'c'],
			],
			end: 'stall',
		});

		const response = await idleTimeoutFetch({ fetch: inner.fetch })('https://x.test');
		const reader = response.body!.getReader();

		for (const expected of ['a', 'b', 'c']) {
			const { value } = await reader.read();
			expect(new TextDecoder().decode(value)).toBe(expected);
		}

		const read = reader.read();

		await vi.advanceTimersByTimeAsync(N - 1);
		expect(inner.signals[0]?.aborted).toBe(false);
		await Promise.all([
			expect(read).rejects.toBeInstanceOf(ModelStreamIdleTimeoutError),
			vi.advanceTimersByTimeAsync(1),
		]);
		expect(inner.signals[0]?.reason).toBeInstanceOf(ModelStreamIdleTimeoutError);
		expect(vi.getTimerCount()).toBe(0);
	});

	test('fails a request whose response headers never arrive', async () => {
		const inner = scriptedFetch({ end: 'hang' });
		await Promise.all([
			expect(idleTimeoutFetch({ fetch: inner.fetch })('https://x.test')).rejects.toBeInstanceOf(
				ModelStreamIdleTimeoutError,
			),
			vi.advanceTimersByTimeAsync(N),
		]);
		expect(inner.signals[0]?.aborted).toBe(true);
	});

	test('fails a response that sends headers but never a body byte', async () => {
		const inner = scriptedFetch({ end: 'stall' });
		const response = await idleTimeoutFetch({ fetch: inner.fetch })('https://x.test');
		await Promise.all([
			expect(readAll(response)).rejects.toBeInstanceOf(ModelStreamIdleTimeoutError),
			vi.advanceTimersByTimeAsync(N),
		]);
	});

	test('reports the timeout when the fetch fails with a plain AbortError on abort', async () => {
		const inner = scriptedFetch({ end: 'hang', abortWith: 'plain' });

		await Promise.all([
			expect(idleTimeoutFetch({ fetch: inner.fetch })('https://x.test')).rejects.toBeInstanceOf(
				ModelStreamIdleTimeoutError,
			),
			vi.advanceTimersByTimeAsync(N),
		]);
	});

	test('reports the timeout when the body fails with a plain AbortError on abort', async () => {
		const inner = scriptedFetch({ chunks: [[0, 'a']], end: 'stall', abortWith: 'plain' });
		const response = await idleTimeoutFetch({ fetch: inner.fetch })('https://x.test');

		await Promise.all([
			expect(readAll(response)).rejects.toBeInstanceOf(ModelStreamIdleTimeoutError),
			vi.advanceTimersByTimeAsync(N),
		]);
	});

	test('starts no idle timer for a body nobody reads', async () => {
		const inner = scriptedFetch({ end: 'stall' });

		await idleTimeoutFetch({ fetch: inner.fetch })('https://x.test');
		await vi.advanceTimersByTimeAsync(0);

		expect(vi.getTimerCount()).toBe(0);
		await vi.advanceTimersByTimeAsync(N);
		expect(inner.signals[0]?.aborted).toBe(false);
	});

	test('keeps a ten-minute stream of slow deltas', async () => {
		const chunks = Array.from({ length: 30 }, (): [number, string] => [20_000, 'x']);
		const inner = scriptedFetch({ chunks });
		const response = await idleTimeoutFetch({ fetch: inner.fetch })('https://x.test');
		const body = readAll(response);

		await vi.advanceTimersByTimeAsync(600_000);
		await expect(body).resolves.toBe('x'.repeat(30));
		expect(inner.signals[0]?.aborted).toBe(false);
	});

	test('keeps a stream that is silent for just under the limit', async () => {
		const inner = scriptedFetch({
			chunks: [
				[0, 'thinking'],
				[N - 1, 'done'],
			],
		});

		const response = await idleTimeoutFetch({ fetch: inner.fetch })('https://x.test');
		const body = readAll(response);

		await vi.advanceTimersByTimeAsync(N);
		await expect(body).resolves.toBe('thinkingdone');
	});

	test('passes a dropped connection error through unchanged', async () => {
		const inner = scriptedFetch({ chunks: [[0, 'a']], end: 'drop' });
		const response = await idleTimeoutFetch({ fetch: inner.fetch })('https://x.test');

		await expect(readAll(response)).rejects.toThrow(new TypeError('terminated'));
		expect(vi.getTimerCount()).toBe(0);
	});

	test('passes a caller abort through as the caller reason', async () => {
		const inner = scriptedFetch({ chunks: [[0, 'a']], end: 'stall' });
		const caller = new AbortController();

		const response = await idleTimeoutFetch({ fetch: inner.fetch })('https://x.test', {
			signal: caller.signal,
		});

		const reader = response.body!.getReader();

		await reader.read();
		const read = reader.read();
		caller.abort();

		await expect(read).rejects.toMatchObject({ name: 'AbortError' });
		expect(vi.getTimerCount()).toBe(0);
	});

	test('cancelling the body cancels the upstream request', async () => {
		const inner = scriptedFetch({ chunks: [[0, 'a']], end: 'stall' });
		const response = await idleTimeoutFetch({ fetch: inner.fetch })('https://x.test');
		const reader = response.body!.getReader();

		await reader.read();
		const read = reader.read();
		await reader.cancel();

		await expect(read).resolves.toEqual({ done: true, value: undefined });
		expect(inner.signals[0]?.aborted).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});
});

// Codex Responses and OpenAI Chat Completions SSE, as the two routes stream them.
const sse = (events: object[]) => events.map((event) => `data: ${JSON.stringify(event)}\n\n`);

type Route = {
	name: string;
	provider: Pick<Provider, 'streamSimple'>;
	model: Model<Api> | undefined;
	apiKey: string;
	head: string[];
	delta: (text: string) => string[];
	tail: string[];
};

const routes: Route[] = [
	{
		name: 'OpenCode Go (chat completions)',
		provider: openCodeGoRouteProvider,
		model: openCodeGoModels.find((model) => model.id === OPENCODE_GO_DEFAULT_ID),
		apiKey: 'test',
		head: sse([{ id: 'c', choices: [{ index: 0, delta: { role: 'assistant', content: 'a' } }] }]),
		delta: (text: string) =>
			sse([{ id: 'c', choices: [{ index: 0, delta: { reasoning_content: text } }] }]),
		tail: sse([{ id: 'c', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }]),
	},
	{
		name: 'ChatGPT (Codex responses)',
		provider: createOpenAICodexProvider(async () => 'unused'),
		model: openaiCodexProvider()
			.getModels()
			.find((model) => model.id === OPENAI_CODEX_MODEL_ID),
		apiKey: `a.${btoa(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct' } }))}.b`,
		head: sse([
			{ type: 'response.created', response: { id: 'r' } },
			{
				type: 'response.output_item.added',
				output_index: 0,
				item: { type: 'reasoning', id: 'rs', summary: [] },
			},
		]),
		delta: (text: string) =>
			sse([{ type: 'response.reasoning_summary_text.delta', output_index: 0, delta: text }]),
		tail: sse([
			{
				type: 'response.output_item.done',
				output_index: 0,
				item: { type: 'reasoning', id: 'rs', summary: [] },
			},
			{ type: 'response.completed', response: { id: 'r', status: 'completed' } },
		]),
	},
];

describe.each(routes)('$name route', ({ provider, model, apiKey, head, delta, tail }) => {
	const now = (chunks: string[]) => chunks.map((chunk): [number, string] => [0, chunk]);

	async function streamOnce(script: Script, signal?: AbortSignal) {
		if (!model) throw new Error('route model missing from its catalog');
		const inner = scriptedFetch(script);

		const result = provider
			.streamSimple(model, normalizeContext({ messages: [] }), {
				apiKey,
				fetch: inner.fetch,
				signal,
			})
			.result();

		return { result, inner };
	}

	test('completes a healthy stream', async () => {
		const { result } = await streamOnce({ chunks: now([...head, ...delta('x'), ...tail]) });

		await expect(result).resolves.toMatchObject({ stopReason: 'stop' });
		expect(vi.getTimerCount()).toBe(0);
	});

	test('turns a stall after three chunks into a retryable error', async () => {
		const { result } = await streamOnce({
			chunks: now([...head, ...delta('x'), ...delta('y')]),
			end: 'stall',
		});

		await vi.advanceTimersByTimeAsync(N);
		const message = await result;
		expect(message.stopReason).toBe('error');
		expect(message.errorMessage).toMatch(FLUE_RETRYABLE);
	});

	test('turns a stall before the first byte into a retryable error', async () => {
		const { result } = await streamOnce({ end: 'hang' });

		await vi.advanceTimersByTimeAsync(N);
		const message = await result;
		expect(message.stopReason).toBe('error');
		expect(message.errorMessage).toMatch(FLUE_RETRYABLE);
	});

	test('keeps ten minutes of reasoning deltas', async () => {
		const deltas = Array.from({ length: 30 }, (): [number, string] => [20_000, delta('x')[0]!]);
		const { result } = await streamOnce({ chunks: [...now(head), ...deltas, ...now(tail)] });

		await vi.advanceTimersByTimeAsync(600_000);
		await expect(result).resolves.toMatchObject({ stopReason: 'stop' });
	});

	test('keeps a reasoning silence just under the limit', async () => {
		const { result } = await streamOnce({
			chunks: [...now(head), [N - 1_000, delta('x')[0]!], ...now(tail)],
		});

		await vi.advanceTimersByTimeAsync(N);
		await expect(result).resolves.toMatchObject({ stopReason: 'stop' });
	});

	test('keeps a dropped connection retryable', async () => {
		const { result } = await streamOnce({ chunks: now(head), end: 'drop' });
		const message = await result;

		expect(message.stopReason).toBe('error');
		expect(message.errorMessage).toMatch(/terminated/);
	});

	test('reports a caller abort as aborted, not as a timeout', async () => {
		const caller = new AbortController();
		const { result } = await streamOnce({ chunks: now(head), end: 'stall' }, caller.signal);

		await vi.advanceTimersByTimeAsync(1_000);
		caller.abort();
		const message = await result;
		expect(message.stopReason).toBe('aborted');
		expect(vi.getTimerCount()).toBe(0);
	});
});
