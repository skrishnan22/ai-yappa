import { createMcpConnection } from '@flue/runtime';
import * as v from 'valibot';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { mcpSetupFetch, resetMcpSetupCooldownsForTests } from './mcp-setup-fetch.ts';

type Behavior = 'json' | 'sse' | 'sseOpen' | 'hung' | 'sseStall' | 'e500';

type Server = {
	behavior: (method: string) => Behavior;
	delayMs?: (method: string) => number;
};

const TIMEOUT_MS = 200;

let methods: string[] = [];

const abortable = (signal: AbortSignal | null | undefined) =>
	new Promise<never>((_, reject) => {
		signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
	});

function sseBody(text: string, keepOpen: boolean): ReadableStream<Uint8Array> {
	const bytes = new TextEncoder().encode(text);

	return new ReadableStream({
		start(controller) {
			// Split mid-line, CRLF framing, to exercise chunked parsing.
			controller.enqueue(bytes.slice(0, 7));
			controller.enqueue(bytes.slice(7));

			if (!keepOpen) controller.close();
		},
	});
}

function serve({ behavior, delayMs = () => 0 }: Server): void {
	vi.stubGlobal(
		'fetch',
		vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
			const raw = init?.body;

			if (init?.method !== 'POST' || !v.is(v.string(), raw)) {
				return new Response(null, { status: 405 });
			}

			const body = JSON.parse(raw);
			methods.push(body.method);

			const mode = behavior(body.method);

			if (mode === 'hung') return abortable(init.signal);

			await Promise.race([
				new Promise((resolve) => setTimeout(resolve, delayMs(body.method))),
				abortable(init.signal),
			]);

			if (mode === 'e500') return new Response('boom', { status: 500 });

			if (body.id === undefined) return new Response(null, { status: 202 });

			if (mode === 'sseStall') {
				return new Response(new ReadableStream(), {
					headers: { 'content-type': 'text/event-stream' },
				});
			}

			const result =
				body.method === 'initialize'
					? {
							protocolVersion: body.params.protocolVersion,
							capabilities: { tools: {} },
							serverInfo: { name: 'fake', version: '1' },
						}
					: body.method === 'tools/list'
						? {
								tools: [
									{
										name: 'search',
										description: 'd',
										inputSchema: { type: 'object', properties: {} },
									},
								],
							}
						: { content: [{ type: 'text', text: 'long answer' }] };

			const message = JSON.stringify({ jsonrpc: '2.0', id: body.id, result });

			if (mode === 'json') return Response.json(JSON.parse(message));

			const log = JSON.stringify({
				jsonrpc: '2.0',
				method: 'notifications/message',
				params: { level: 'info', data: 'x' },
			});

			return new Response(
				sseBody(
					`event: message\r\ndata: ${log}\r\n\r\nid: 1\r\ndata: ${message}\r\n\r\n`,
					mode === 'sseOpen',
				),
				{ headers: { 'content-type': 'text/event-stream' } },
			);
		}),
	);
}

function connect(fetch: typeof globalThis.fetch) {
	return createMcpConnection({ name: 'fake', url: 'https://fake.test/mcp', fetch });
}

async function elapsed<T>(work: Promise<T>): Promise<{ ms: number; value?: T; error?: Error }> {
	const start = performance.now();

	try {
		const value = await work;

		return { ms: performance.now() - start, value };
	} catch (error) {
		if (!(error instanceof Error)) throw error;

		return { ms: performance.now() - start, error };
	}
}

beforeEach(() => {
	methods = [];
	resetMcpSetupCooldownsForTests();
});

afterEach(() => {
	vi.unstubAllGlobals();
});

test.each(['hung', 'sseStall'] as const)(
	'bounds a %s initialize and skips the server during the cooldown',
	async (mode) => {
		serve({ behavior: () => mode });
		let clock = 1_000_000;

		const fetch = mcpSetupFetch({
			server: 'fake',
			timeoutMs: TIMEOUT_MS,
			cooldownMs: 60_000,
			now: () => clock,
		});

		const first = await elapsed(connect(fetch));
		expect(first.error?.message).toBe('MCP server "fake" did not answer initialize within 200 ms');
		expect(first.ms).toBeLessThan(TIMEOUT_MS + 1_000);

		methods = [];
		clock += 30_000;
		const second = await elapsed(connect(fetch));
		expect(second.error?.message).toMatch(/timed out during setup 30 s ago/);
		expect(second.ms).toBeLessThan(100);
		expect(methods).toEqual([]);

		clock += 30_001;
		serve({ behavior: () => 'json' });
		const third = await connect(fetch);
		expect(third.tools.map((tool) => tool.name)).toEqual(['mcp__fake__search']);
	},
);

test.each(['json', 'sse', 'sseOpen'] as const)(
	'connects a healthy %s server that is slower than half the bound',
	async (mode) => {
		serve({ behavior: () => mode, delayMs: (method) => (method === 'initialize' ? 120 : 10) });

		const connection = await connect(mcpSetupFetch({ server: 'fake', timeoutMs: TIMEOUT_MS }));

		expect(connection.tools.map((tool) => tool.name)).toEqual(['mcp__fake__search']);
		expect(methods).toEqual(['initialize', 'notifications/initialized', 'tools/list']);
		await connection.close();
	},
);

test.each(['json', 'sse'] as const)(
	'does not cut off a %s tool call that outlasts the setup bound',
	async (mode) => {
		serve({
			behavior: () => mode,
			delayMs: (method) => (method === 'tools/call' ? TIMEOUT_MS * 4 : 0),
		});

		const fetch = mcpSetupFetch({ server: 'fake', timeoutMs: TIMEOUT_MS });

		const call = fetch('https://fake.test/mcp', {
			method: 'POST',
			body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: {} }),
		}).then((response) => response.text());

		const result = await elapsed(call);

		expect(result.error).toBeUndefined();
		expect(result.value).toContain('long answer');
		expect(result.ms).toBeGreaterThan(TIMEOUT_MS * 4 - 50);
	},
);

test('fails fast on an HTTP error and does not start a cooldown', async () => {
	serve({ behavior: () => 'e500' });
	const fetch = mcpSetupFetch({ server: 'fake', timeoutMs: TIMEOUT_MS });

	const first = await elapsed(connect(fetch));
	expect(first.error?.message).toMatch(/boom/);
	expect(first.ms).toBeLessThan(TIMEOUT_MS);

	methods = [];
	await elapsed(connect(fetch));
	expect(methods).toEqual(['initialize']);
});

test('passes requests other than setup through untouched', async () => {
	const inner = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 405 }));
	vi.stubGlobal('fetch', inner);

	const fetch = mcpSetupFetch({ server: 'fake', timeoutMs: TIMEOUT_MS });

	const init = {
		method: 'POST',
		body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: {} }),
	};

	await fetch('https://fake.test/mcp', init);
	await fetch('https://fake.test/mcp', { method: 'GET' });

	expect(inner.mock.calls).toEqual([
		['https://fake.test/mcp', init],
		['https://fake.test/mcp', { method: 'GET' }],
	]);
});

const initializeRequest = {
	method: 'POST',
	body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} }),
};

function serveSse(stream: string): void {
	vi.stubGlobal(
		'fetch',
		vi.fn<typeof globalThis.fetch>(
			async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } }),
		),
	);
}

test('an SSE setup stream that closes without an answer or an event id fails fast', async () => {
	serveSse('event: message\n\n');
	const fetch = mcpSetupFetch({ server: 'fake', timeoutMs: TIMEOUT_MS });

	await expect(fetch('https://fake.test/mcp', initializeRequest)).rejects.toThrow(
		'MCP server closed the initialize event stream without a response',
	);
});

test('an SSE setup stream that closes after an event id is left for the SDK to resume', async () => {
	serveSse('id: 1\ndata:\n\n');
	const fetch = mcpSetupFetch({ server: 'fake', timeoutMs: TIMEOUT_MS });

	const response = await fetch('https://fake.test/mcp', initializeRequest);
	const text = await response.text();

	expect(text).toBe('id: 1\ndata:\n\n');
});

/** Answers every `initialize` with `respond`; other methods are not reached. */
function serveInitialize(respond: (init: RequestInit) => Promise<Response>): void {
	vi.stubGlobal(
		'fetch',
		vi.fn<typeof globalThis.fetch>(async (_input, init) => {
			if (!init) throw new Error('expected a request init');

			return respond(init);
		}),
	);
}

function openSse(text: string, onCancel: () => void = () => undefined): Response {
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			if (text) controller.enqueue(new TextEncoder().encode(text));
		},
		cancel: onCancel,
	});

	return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

const initializeResult = (id: number) =>
	JSON.stringify({
		jsonrpc: '2.0',
		id,
		result: {
			protocolVersion: '2025-06-18',
			capabilities: { tools: {} },
			serverInfo: { name: 'fake', version: '1' },
		},
	});

test.each([
	{ name: 'a buffered chunk', text: ': keep-alive\n\n' },
	{ name: 'no data yet', text: '' },
])(
	'bounds and cancels a response whose headers arrive after the deadline, with $name',
	{ timeout: 5_000 },
	async ({ text }) => {
		let cancelled = false;

		serveInitialize(async () => {
			// Ignores the abort, as a slow network stack may.
			await new Promise((resolve) => setTimeout(resolve, TIMEOUT_MS + 100));

			return openSse(text, () => {
				cancelled = true;
			});
		});

		const result = await elapsed(connect(mcpSetupFetch({ server: 'fake', timeoutMs: TIMEOUT_MS })));

		expect(result.error?.message).toBe('MCP server "fake" did not answer initialize within 200 ms');
		expect(result.ms).toBeLessThan(TIMEOUT_MS + 1_000);
		expect(cancelled).toBe(true);
	},
);

test("one instance's setup timeout does not fail another instance's handshake in flight", async () => {
	serve({ behavior: () => 'hung' });
	const fetch = mcpSetupFetch({ server: 'fake', timeoutMs: TIMEOUT_MS });

	// Instance A's initialize times out and starts the isolate-wide cooldown.
	expect((await elapsed(connect(fetch))).error?.message).toMatch(/did not answer initialize/);

	serve({ behavior: () => 'json' });
	methods = [];

	// A new connection skips the server...
	await expect(connect(fetch)).rejects.toThrow(/timed out during setup/);

	// ...but instance B, already past initialize, finishes its handshake.

	const initialized = await fetch('https://fake.test/mcp', {
		method: 'POST',
		body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
	});

	const list = await fetch('https://fake.test/mcp', {
		method: 'POST',
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
	});

	expect([initialized.status, list.status]).toEqual([202, 200]);
	expect(methods).toEqual(['notifications/initialized', 'tools/list']);
});

test(
	"another connection's later setup step does not clear a timeout's cooldown",
	{ timeout: 5_000 },
	async () => {
		let initializes = 0;

		serve({
			// Every initialize but B's hangs. B's initialize answers at 100 ms and
			// its notifications/initialized at ~250 ms: after A's 200 ms timeout.
			behavior: (method) => (method === 'initialize' && ++initializes !== 2 ? 'hung' : 'json'),
			delayMs: (method) =>
				method === 'initialize' ? 100 : method === 'notifications/initialized' ? 150 : 0,
		});

		const fetch = mcpSetupFetch({ server: 'fake', timeoutMs: TIMEOUT_MS });
		const a = elapsed(connect(fetch));
		const b = elapsed(connect(fetch));

		expect((await a).error?.message).toMatch(/did not answer initialize/);
		expect((await b).value?.tools.map((tool) => tool.name)).toEqual(['mcp__fake__search']);

		// The next turn skips the server instead of waiting on initialize again.
		methods = [];

		const next = await elapsed(connect(fetch));

		expect(next.error?.message).toMatch(/timed out during setup/);
		expect(methods).toEqual([]);
	},
);

test.each([
	{ name: 'an id with no data line', stream: 'id: 1\n\n' },
	{ name: 'an empty id', stream: 'id:\ndata: x\n\n' },
	{ name: 'an unterminated event', stream: 'id: 1\ndata: x' },
])(
	'a setup stream that closes after $name fails fast, as the SDK would not resume it',
	{ timeout: 5_000 },
	async ({ stream }) => {
		serveInitialize(
			async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } }),
		);

		const result = await elapsed(connect(mcpSetupFetch({ server: 'fake', timeoutMs: 2_000 })));

		expect(result.error?.message).toBe(
			'MCP server closed the initialize event stream without a response',
		);
		expect(result.ms).toBeLessThan(1_000);
	},
);

test.each([
	{
		name: 'under a non-message event type',
		event: `event: other\ndata: ${initializeResult(0)}\n\n`,
	},
	{
		name: 'without jsonrpc 2.0',
		event: `data: ${JSON.stringify({ id: 0, result: { protocolVersion: '2025-06-18' } })}\n\n`,
	},
])(
	'a reply the SDK would ignore ($name) does not end the setup read',
	{ timeout: 5_000 },
	async ({ event }) => {
		serveInitialize(async () => openSse(event));

		const result = await elapsed(connect(mcpSetupFetch({ server: 'fake', timeoutMs: TIMEOUT_MS })));

		expect(result.error?.message).toBe('MCP server "fake" did not answer initialize within 200 ms');
	},
);

test('keeps events before the reply in order and drops the rest of an open stream', async () => {
	const log = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'x' } })}\n\n`;
	const reply = `id: 7\ndata: ${initializeResult(0)}\n\n`;

	serveInitialize(async () => openSse(`${log}: comment\n\n${reply}data: later\n\n`));

	const response = await mcpSetupFetch({ server: 'fake', timeoutMs: TIMEOUT_MS })(
		'https://fake.test/mcp',
		initializeRequest,
	);

	const text = await response.text();

	expect(text).toBe(`${log}: comment\n\n${reply}`);
});

test('finds the reply wherever the stream splits, CRLF framing included', async () => {
	const stream = `: hi\r\n\r\nevent: message\r\ndata: ${initializeResult(0)}\r\n\r\n`;
	const bytes = new TextEncoder().encode(stream);
	const fetch = mcpSetupFetch({ server: 'fake', timeoutMs: TIMEOUT_MS });

	for (let split = 1; split < bytes.length; split++) {
		serveInitialize(async () => {
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(bytes.slice(0, split));
					controller.enqueue(bytes.slice(split));
				},
			});

			return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
		});

		const response = await fetch('https://fake.test/mcp', initializeRequest);
		const text = await response.text();

		expect(text).toBe(stream);
	}
});
