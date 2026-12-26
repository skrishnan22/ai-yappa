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
 * A server whose setup timed out fails new connections fast until a 60 s
 * cooldown expires, so later turns in the same isolate do not wait again.
 * Errors that are already fast (HTTP errors, refused connections) do not
 * start a cooldown.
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
	v.object({
		jsonrpc: v.literal('2.0'),
		id: v.union([v.string(), v.number()]),
		result: v.unknown(),
	}),
	v.object({
		jsonrpc: v.literal('2.0'),
		id: v.union([v.string(), v.number()]),
		error: v.unknown(),
	}),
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

		// Only a new connection checks the cooldown: another instance in this
		// isolate may be mid-handshake with the same server.
		if (message.method === 'initialize' && timedOutAt && now() - timedOutAt < cooldownMs) {
			throw new Error(
				`MCP server "${server}" timed out during setup ${Math.round((now() - timedOutAt) / 1000)} s ago; skipped until the cooldown ends`,
			);
		}

		const deadline = new AbortController();
		const timer = setTimeout(() => deadline.abort(), timeoutMs);
		const signal = init?.signal ? AbortSignal.any([init.signal, deadline.signal]) : deadline.signal;

		try {
			const response = await globalThis.fetch(input, { ...init, signal });

			// A success does not clear a cooldown: it may be another connection's
			// later step, which says nothing about initialize. It expires instead.
			return await readSetupResponse({ response, message, signal });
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

	// The deadline may already have passed while the headers were in flight.
	if (signal.aborted) onAbort();
	else signal.addEventListener('abort', onAbort, { once: true });

	const decoder = new TextDecoder();
	const chunks: Uint8Array[] = [];
	const scanner = sseScanner();
	let finished = false;

	try {
		for (;;) {
			const { value, done } = await reader.read();
			signal.throwIfAborted();

			if (done) {
				finished = true;
				break;
			}

			if (!sse) {
				chunks.push(value);
				continue;
			}

			const end = scanner.push(decoder.decode(value, { stream: true }), message.id);

			if (end) return copyResponse(response, new TextEncoder().encode(scanner.text.slice(0, end)));
		}
	} finally {
		signal.removeEventListener('abort', onAbort);

		if (!finished) reader.cancel().catch(() => undefined);
	}

	if (!sse) return copyResponse(response, concat(chunks));

	// With a dispatched event id the SDK resumes the stream with a GET; without
	// one it would wait out its own 60 s request timeout for an answer that
	// never comes.
	if (!scanner.primed) {
		throw new Error(`MCP server closed the ${message.method} event stream without a response`);
	}

	return copyResponse(response, new TextEncoder().encode(scanner.text + decoder.decode()));
}

/**
 * Incremental SSE scan with the SDK's rules (eventsource-parser 3): lines end
 * at CR, LF, or CRLF; an event dispatches at a blank line only if it had a
 * data line; the SDK reads JSON-RPC only from events typed `message` or
 * untyped, and resumes a stream only after an event with a non-empty id.
 */
function sseScanner() {
	let text = '';
	let cursor = 0;
	let primed = false;
	let id = '';
	let type = '';
	let data: string[] = [];

	/** The next complete line, or `undefined`. A trailing CR may be half a CRLF. */
	function nextLine(): string | undefined {
		const lf = text.indexOf('\n', cursor);
		const cr = text.indexOf('\r', cursor);
		const end = lf === -1 || (cr !== -1 && cr < lf) ? cr : lf;

		if (end === -1 || (end === cr && end === text.length - 1)) return undefined;

		const line = text.slice(cursor, end);
		cursor = end + (text.startsWith('\r\n', end) ? 2 : 1);

		return line;
	}

	return {
		get text() {
			return text;
		},
		get primed() {
			return primed;
		},
		/** Appends text; returns the offset just past the reply to `requestId`, once seen. */
		push(chunk: string, requestId: SetupMessage['id']): number | undefined {
			text += chunk;

			for (let line = nextLine(); line !== undefined; line = nextLine()) {
				if (line === '') {
					const dispatched = data.length > 0;
					const reply = dispatched && (!type || type === 'message') && isReply(data, requestId);

					if (dispatched && id) primed = true;

					id = '';
					type = '';
					data = [];

					if (reply) return cursor;

					continue;
				}

				const colon = line.indexOf(':');
				const field = colon === -1 ? line : line.slice(0, colon);

				const value =
					colon === -1 ? '' : line.slice(line.startsWith(': ', colon) ? colon + 2 : colon + 1);

				if (field === 'data') data.push(value);
				else if (field === 'event') type = value;
				else if (field === 'id' && !value.includes('\0')) id = value;
			}

			return undefined;
		},
	};
}

function isReply(data: readonly string[], id: SetupMessage['id']): boolean {
	try {
		const parsed = v.safeParse(responseSchema, JSON.parse(data.join('\n')));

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
