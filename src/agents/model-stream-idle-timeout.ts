import type { ProviderStreams, StreamOptions } from '@earendil-works/pi-ai';

type Fetch = NonNullable<StreamOptions['fetch']>;

/**
 * How long a model request may go without receiving a byte, from dispatch
 * through the last body chunk. Matches the official Codex client's
 * `stream_idle_timeout_ms` default against the same backend. Codex streams
 * `response.reasoning_summary_text.delta` and DeepSeek streams
 * `reasoning_content` while they think, and DeepSeek sends `: keep-alive`
 * comments while a request waits, so healthy streams stay well inside it.
 */
export const MODEL_STREAM_IDLE_TIMEOUT_MS = 300_000;

/**
 * A model request that went silent. The message says "timed out" on purpose:
 * Flue retries a model error only when its text matches a transient pattern,
 * and the OpenAI SDK maps fetch errors that say "timed out" to
 * `APIConnectionTimeoutError`. The name must not be `AbortError`, or the SDK
 * ends the stream silently and pi reads the partial output as a finished turn.
 */
export class ModelStreamIdleTimeoutError extends Error {
	constructor(idleMs: number) {
		super(`Model stream timed out: no bytes received for ${Math.round(idleMs / 1000)}s`);
		this.name = 'ModelStreamIdleTimeoutError';
	}
}

/**
 * Rejects with `ModelStreamIdleTimeoutError` and calls `onTimeout` when
 * `promise` does not settle within `idleMs`. It rejects before `onTimeout`
 * aborts the request: a fetch that rejects inside its abort listener would
 * otherwise win the race with its own `AbortError`. A late rejection of
 * `promise` stays handled because `Promise.race` subscribes to it.
 */
async function withinIdle<T>({
	promise,
	idleMs,
	onTimeout,
}: {
	promise: Promise<T>;
	idleMs: number;
	onTimeout: (error: ModelStreamIdleTimeoutError) => void;
}): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;

	const idle = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			const error = new ModelStreamIdleTimeoutError(idleMs);

			reject(error);
			onTimeout(error);
		}, idleMs);
	});

	try {
		return await Promise.race([promise, idle]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Re-streams `body`, failing it when one upstream read waits longer than
 * `idleMs`. With a high-water mark of 0 it reads upstream only while the
 * consumer waits, so a slow or absent consumer never counts as provider
 * silence and an unread body holds no timer.
 */
function idleBoundedBody({
	body,
	idleMs,
	abort,
}: {
	body: ReadableStream<Uint8Array>;
	idleMs: number;
	abort: (reason?: Error) => void;
}): ReadableStream<Uint8Array> {
	const reader = body.getReader();
	let settled = false;

	return new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				try {
					const chunk = await withinIdle({ promise: reader.read(), idleMs, onTimeout: abort });

					if (settled) return;

					if (chunk.done) {
						settled = true;
						controller.close();
					} else {
						controller.enqueue(chunk.value);
					}
				} catch (error) {
					if (settled) return;
					settled = true;
					reader.cancel(error).catch(() => {});
					controller.error(error);
				}
			},
			// Cancel before aborting: undici errors the body synchronously on
			// abort, and cancelling an errored stream rejects.
			cancel() {
				settled = true;

				const cancelled = reader.cancel().catch(() => {});

				abort();

				return cancelled;
			},
		},
		{ highWaterMark: 0 },
	);
}

/**
 * Wraps `fetch` so a request that receives no bytes for `idleMs` (before the
 * response headers or between body chunks) aborts its connection and fails
 * with `ModelStreamIdleTimeoutError`. A caller abort passes through unchanged.
 */
export function idleTimeoutFetch({
	fetch,
	idleMs = MODEL_STREAM_IDLE_TIMEOUT_MS,
}: {
	fetch?: Fetch;
	idleMs?: number;
}): Fetch {
	return async (input, init) => {
		const connection = new AbortController();
		const callerSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);

		const signal = callerSignal
			? AbortSignal.any([callerSignal, connection.signal])
			: connection.signal;

		const abort = (reason?: Error) => connection.abort(reason);

		const response = await withinIdle({
			promise: (fetch ?? globalThis.fetch)(input, { ...init, signal }),
			idleMs,
			onTimeout: abort,
		});

		if (!response.body) return response;

		return new Response(idleBoundedBody({ body: response.body, idleMs, abort }), {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers,
		});
	};
}

/** Gives both stream entrypoints an idle-bounded `fetch`; see `idleTimeoutFetch`. */
export function withStreamIdleTimeout<T extends ProviderStreams>(streams: T): T {
	return {
		...streams,
		stream: (model, context, options) =>
			streams.stream(model, context, {
				...options,
				fetch: idleTimeoutFetch({ fetch: options?.fetch }),
			}),
		streamSimple: (model, context, options) =>
			streams.streamSimple(model, context, {
				...options,
				fetch: idleTimeoutFetch({ fetch: options?.fetch }),
			}),
	};
}
