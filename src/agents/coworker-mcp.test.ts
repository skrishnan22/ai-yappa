import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	getCurrentTools,
	type TranscriptContext,
} from '@earendil-works/pi-ai';
import { init } from '@flue/runtime';
import { sqlite, start } from '@flue/runtime/node';
import * as v from 'valibot';
import { afterEach, expect, test, vi } from 'vitest';
import { INTEGRATION_CATALOG } from '../integrations/mcp-catalog.ts';
import {
	MCP_SETUP_REQUEST_TIMEOUT_MS,
	resetMcpSetupCooldownsForTests,
} from '../integrations/mcp-setup-fetch.ts';
import { Coworker } from './coworker.ts';
import { coworkerModel } from './model-choice.ts';

const TOOL_CALL_MS = MCP_SETUP_REQUEST_TIMEOUT_MS + 1_000;

const abortable = (signal: AbortSignal | null | undefined) =>
	new Promise<never>((_, reject) => {
		signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
	});

/** Cloudflare answers (its tool call outlasts the setup bound); Honeycomb never does. */
async function fakeMcp(input: string | URL | Request, request?: RequestInit): Promise<Response> {
	const host = new URL(input instanceof Request ? input.url : input).host;

	const raw = request?.body;

	if (request?.method !== 'POST' || !v.is(v.string(), raw)) {
		return new Response(null, { status: 405 });
	}

	if (host.includes('honeycomb')) return abortable(request.signal);

	const body = JSON.parse(raw);

	if (body.id === undefined) return new Response(null, { status: 202 });

	if (body.method === 'tools/call') {
		await new Promise((resolve) => setTimeout(resolve, TOOL_CALL_MS));
	}

	const result =
		body.method === 'initialize'
			? {
					protocolVersion: body.params.protocolVersion,
					capabilities: { tools: {} },
					serverInfo: { name: 'fake', version: '1' },
				}
			: body.method === 'tools/list'
				? { tools: [{ name: 'search', inputSchema: { type: 'object', properties: {} } }] }
				: { content: [{ type: 'text', text: 'long answer' }] };

	return Response.json({ jsonrpc: '2.0', id: body.id, result });
}

afterEach(() => {
	resetMcpSetupCooldownsForTests();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

test(
	'a hung MCP server costs one setup bound, the turn runs without its tools, and a long tool call on a healthy server finishes',
	{ timeout: 30_000 },
	async () => {
		vi.stubEnv('DAYTONA_API_KEY', 'test');
		vi.stubEnv('OPENCODE_API_KEY', 'test');
		vi.stubEnv('SLACK_BOT_TOKEN', '');
		vi.stubEnv('EXA_API_KEY', '');
		vi.stubEnv('PARALLEL_API_KEY', '');

		for (const entry of INTEGRATION_CATALOG) {
			const on = entry.name === 'cloudflare' || entry.name === 'honeycomb';
			vi.stubEnv(entry.authEnv, on ? 'token' : '');
		}

		vi.stubGlobal('fetch', vi.fn(fakeMcp));
		vi.spyOn(console, 'warn').mockImplementation(() => {});

		const [provider, modelId] = coworkerModel(undefined, false).specifier.split('/');

		if (!provider || !modelId) throw new Error('expected a provider/model specifier');

		const model = fauxProvider({ provider, models: [{ id: modelId, contextWindow: 1_000_000 }] });
		const seen: { at: number; tools: string[]; transcript: string }[] = [];

		const record = (context: TranscriptContext) =>
			seen.push({
				at: performance.now(),
				tools: getCurrentTools(context.messages).map((tool) => tool.name),
				transcript: JSON.stringify(context.messages),
			});

		model.setResponses([
			(context: TranscriptContext) => {
				record(context);

				return fauxAssistantMessage(fauxToolCall('mcp__cloudflare__search', {}));
			},
			(context: TranscriptContext) => {
				record(context);

				return fauxAssistantMessage(fauxToolCall('reply_in_slack_thread', { text: 'ok' }));
			},
			fauxAssistantMessage('Done'),
		]);

		const dir = await mkdtemp(join(tmpdir(), 'coworker-mcp-'));

		const runtime = await start({
			agents: [Coworker],
			db: sqlite(join(dir, 'flue.db')),
			providers: [model.provider],
		});

		try {
			const agent = init(Coworker, { id: 'mcp-bounded' });
			const startedAt = performance.now();

			const receipt = await agent.dispatch({
				message: 'q',
				initialData: { channelId: 'C1', threadTs: '1', startedAt: '2026-10-14T00:00:00.000Z' },
			});

			await agent.read(receipt);

			const [first, second] = seen;

			if (!first || !second) throw new Error('expected two model calls');

			expect(first.at - startedAt).toBeLessThan(MCP_SETUP_REQUEST_TIMEOUT_MS + 2_000);
			expect(first.tools).toContain('mcp__cloudflare__search');
			expect(first.tools.filter((name) => name.startsWith('mcp__honeycomb__'))).toEqual([]);
			expect(first.transcript).toContain('MCP server \\"honeycomb\\" is unavailable');

			expect(second.at - first.at).toBeGreaterThan(TOOL_CALL_MS - 100);
			expect(second.transcript).toContain('long answer');
		} finally {
			await runtime.stop();
			await rm(dir, { recursive: true, force: true });
		}
	},
);
