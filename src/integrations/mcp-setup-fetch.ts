/**
 * Bounded fetch for MCP connection setup.
 *
 * Flue connects each `useMcpConnection` server on the first submission of an
 * instance, and again after any failed connect. The connection's `timeoutMs`
 * does not reach `initialize`, so one hung server held the first model call of
 * every turn for the MCP SDK's 60 s default. This fetch bounds each setup
 * request (`initialize`, `notifications/initialized`, `tools/list`), body
 * included, and passes every other request through untouched: tool calls, the
 * standalone SSE `GET`, and the session `DELETE` keep the SDK's own limits.
 *
 * A server whose setup timed out fails fast for a short cooldown, so later
 * turns in the same isolate do not wait again. Errors that are already fast
 * (HTTP errors, refused connections) do not start a cooldown.
 */
import * as v from 'valibot';

/** Per setup request. A hung server costs this once per cooldown. */
export const MCP_SETUP_REQUEST_TIMEOUT_MS = 5_000;

export const MCP_SETUP_COOLDOWN_MS = 60_000;

const setupMessageSchema = v.object({
	jsonrpc: v.literal('2.0'),
	method: v.picklist(['initialize', 'notifications/initialized', 'tools/list']),
	id: v.optional(v.union([v.string(), v.number()])),
});

type SetupMessage = v.InferOutput<typeof setupMessageSchema>;

const responseSchema = v.union([
	v.object({ id: v.union([v.string(), v.number()]), result: v.unknown() }),
	v.object({ id: v.union([v.string(), v.number()]), error: v.unknown() }),
]);

/** Isolate-local: server name → when its last setup request timed out. */
const recentTimeouts = new Map<string, number>();

export function resetMcpSetupCooldownsForTests(): void {
	recentTimeouts.clear();
}

function setupMessage(init: RequestInit | undefined): SetupMessage | undefined {
	const body = init?.body;

	if (init?.method !== 'POST' || !v.is(v.string(), body)) return undefined;

	try {
		const result = v.safeParse(setupMessageSchema, JSON.parse(body));

		return result.success ? result.output : undefined;
	} catch {
		return undefined;
	}
}

export function mcpSetupFetch({
	server,
	timeoutMs = MCP_SETUP_REQUEST_TIMEOUT_MS,
	cooldownMs = MCP_SETUP_COOLDOWN_MS,
	now = Date.now,
}: {
	server: string;
	timeoutMs?: number;
	cooldownMs?: number;
	now?: () => number;
}): typeof fetch {
	return async (input, init) => {
		const message = setupMessage(init);

		// Read the global at call time: tests stub it.
		if (!message) return globalThis.fetch(input, init);

		const timedOutAt = recentTimeouts.get(server);

		if (timedOutAt && now() - timedOutAt < cooldownMs) {
			throw new Error(
				`MCP server "${server}" timed out during setup ${Math.round((now() - timedOutAt) / 1000)} s ago; skipped until the cooldown ends`,
			);
		}

		const deadline = new AbortController();
		const timer = setTimeout(() => deadline.abort(), timeoutMs);
		const signal = init?.signal ? AbortSignal.any([init.signal, deadline.signal]) : deadline.signal;

		try {
			const response = await globalThis.fetch(input, { ...init, signal });
			const settled = await readSetupResponse({ response, message, signal });
			recentTimeouts.delete(server);

			return settled;
		} catch (error) {
			if (deadline.signal.aborted && !init?.signal?.aborted) {
				recentTimeouts.set(server, now());
				throw new Error(
					`MCP server "${server}" did not answer ${message.method} within ${timeoutMs} ms`,
					{ cause: error },
				);
			}

			throw error;
		} finally {
			clearTimeout(timer);
		}
	};
}

/**
 * Read the setup response within the deadline, then hand the SDK an
 * already-read copy. An SSE body is read only until the JSON-RPC response for
 * this request arrives, since a server may leave the stream open after it.
 */
async function readSetupResponse({
	response,
	message,
	signal,
}: {
	response: Response;
	message: SetupMessage;
	signal: AbortSignal;
}): Promise<Response> {
	if (!response.body) return response;

	const sse =
		response.ok &&
		message.id !== undefined &&
		response.headers.get('content-type')?.toLowerCase().includes('text/event-stream');

	const reader = response.body.getReader();

	const onAbort = () => {
		reader.cancel(signal.reason).catch(() => undefined);
	};

	signal.addEventListener('abort', onAbort, { once: true });

	const decoder = new TextDecoder();
	const chunks: Uint8Array[] = [];
	let text = '';

	try {
		for (;;) {
			const { value, done } = await reader.read();
			signal.throwIfAborted();

			if (done) break;

			chunks.push(value);

			if (!sse) continue;

			text += decoder.decode(value, { stream: true });
			const head = sseThroughResponse(text, message.id);

			if (head !== undefined) {
				reader.cancel().catch(() => undefined);

				return copyResponse(response, new TextEncoder().encode(head));
			}
		}
	} finally {
		signal.removeEventListener('abort', onAbort);
	}

	// With an event id the SDK resumes the stream with a GET; without one it
	// would wait out its own 60 s request timeout for an answer that never comes.
	if (sse && !/^id:/m.test(text.replace(/\r\n?/g, '\n'))) {
		throw new Error(`MCP server closed the ${message.method} event stream without a response`);
	}

	return copyResponse(response, concat(chunks));
}

/**
 * The SSE text through the event that carries the response to `id`, or
 * `undefined` until that event is complete.
 */
function sseThroughResponse(text: string, id: SetupMessage['id']): string | undefined {
	const blocks = text.replace(/\r\n?/g, '\n').split('\n\n');
	// The last block is still open.
	const complete = blocks.slice(0, -1);
	const index = complete.findIndex((block) => isResponseEvent(block, id));

	return index === -1 ? undefined : `${complete.slice(0, index + 1).join('\n\n')}\n\n`;
}

function isResponseEvent(block: string, id: SetupMessage['id']): boolean {
	const data = block
		.split('\n')
		.filter((line) => line.startsWith('data:'))
		.map((line) => line.slice(line.startsWith('data: ') ? 6 : 5))
		.join('\n');

	if (!data) return false;

	try {
		const parsed = v.safeParse(responseSchema, JSON.parse(data));

		return parsed.success && parsed.output.id === id;
	} catch {
		return false;
	}
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
	const out = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
	let offset = 0;

	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.length;
	}

	return out;
}

function copyResponse(response: Response, body: Uint8Array): Response {
	// The body is already decoded, and an SSE copy may be shorter.
	const headers = new Headers(response.headers);
	headers.delete('content-encoding');
	headers.delete('content-length');

	return new Response(body.length > 0 ? body : null, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}
