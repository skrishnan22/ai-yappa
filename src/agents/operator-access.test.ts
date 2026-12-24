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
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { operatorIds } from '../config.ts';
import { INTEGRATION_CATALOG } from '../integrations/mcp-catalog.ts';
import type { JsonObject } from '../json.ts';
import { Coworker } from './coworker.ts';
import { coworkerModel } from './model-choice.ts';

const TRACE_TOOL = 'mcp__langfuse__getHealth';

const OPERATOR = [...operatorIds][0] ?? '';

const MEMBER = 'UMEMBER';

let directory: string;

let traceCalls: number;

const rpcSchema = v.looseObject({
	id: v.optional(v.union([v.string(), v.number()])),
	method: v.string(),
	params: v.optional(v.looseObject({ protocolVersion: v.optional(v.string()) })),
});

// Flue drops a server that lacks any allowlisted tool, so advertise them all.
const langfuseTools =
	INTEGRATION_CATALOG.find((entry) => entry.name === 'langfuse')?.tools?.map((name) => ({
		name,
		inputSchema: { type: 'object', properties: {} },
	})) ?? [];

// A minimal Langfuse MCP server.
async function mcpServer(request: Request): Promise<Response> {
	if (request.method !== 'POST') return new Response(null, { status: 405 });
	const body = await request.json();
	const { id, method, params } = v.parse(rpcSchema, body);

	if (id === undefined) return new Response(null, { status: 202 });
	const respond = (result: JsonObject) => Response.json({ jsonrpc: '2.0', id, result });

	switch (method) {
		case 'initialize':
			return respond({
				protocolVersion: params?.protocolVersion ?? '',
				capabilities: { tools: {} },
				serverInfo: { name: 'langfuse', version: '1' },
			});
		case 'tools/list':
			return respond({
				tools: langfuseTools,
			});
		case 'tools/call':
			traceCalls++;

			return respond({ content: [{ type: 'text', text: 'trace data' }] });
		default:
			return respond({});
	}
}

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), 'operator-access-'));
	traceCalls = 0;
	vi.stubEnv('DAYTONA_API_KEY', 'test');
	vi.stubEnv('OPENCODE_API_KEY', 'test');
	vi.stubEnv('SLACK_BOT_TOKEN', '');
	vi.stubEnv('EXA_API_KEY', '');
	vi.stubEnv('PARALLEL_API_KEY', '');

	for (const entry of INTEGRATION_CATALOG) vi.stubEnv(entry.authEnv, '');
	vi.stubEnv('LANGFUSE_MCP_BASIC_AUTH', 'test');
	vi.stubGlobal('fetch', async (url: string | URL | Request, options?: RequestInit) => {
		const request = new Request(url, options);

		if (request.url.startsWith('https://us.cloud.langfuse.com/')) return mcpServer(request);
		throw new Error(`Unexpected network request: ${request.url}`);
	});
});

afterEach(async () => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	await rm(directory, { recursive: true, force: true });
});

const callTrace = () => fauxAssistantMessage(fauxToolCall(TRACE_TOOL, {}));

const reply = () => fauxAssistantMessage(fauxToolCall('reply_in_slack_thread', { text: 'Done' }));

const mounted = (context: TranscriptContext) =>
	getCurrentTools(context.messages).some((tool) => tool.name === TRACE_TOOL);

async function withCoworker(
	run: (session: {
		model: ReturnType<typeof fauxProvider>;
		send: (userId?: string) => Promise<() => Promise<void>>;
	}) => Promise<void>,
): Promise<void> {
	const [provider, modelId] = coworkerModel(undefined, false).specifier.split('/');
	const model = fauxProvider({ provider, models: [{ id: modelId ?? 'test' }] });

	const runtime = await start({
		agents: [Coworker],
		db: sqlite(join(directory, 'flue.db')),
		providers: [model.provider],
	});

	try {
		const agent = init(Coworker, { id: 'operator-access' });

		await run({
			model,
			async send(userId) {
				const receipt = await agent.dispatch({
					message: {
						kind: 'signal',
						type: 'slack.message',
						body: 'check the traces',
						attributes: userId ? { userId } : {},
					},
					initialData: {
						channelId: 'C1',
						threadTs: '1',
						startedAt: '2026-12-25T00:00:00.000Z',
					},
				});

				return async () => {
					await agent.read(receipt);
				};
			},
		});
	} finally {
		await runtime.stop();
	}
}

test('mounts trace tools for an operator, then not for a member or an unattended run', async () => {
	await withCoworker(async ({ model, send }) => {
		const seen: boolean[] = [];

		const observeAndReply = (context: TranscriptContext) => {
			seen.push(mounted(context));

			return reply();
		};

		for (const sender of [OPERATOR, MEMBER, undefined]) {
			model.setResponses([observeAndReply, fauxAssistantMessage('Done')]);
			const settled = await send(sender);
			await settled();
		}

		expect(seen).toEqual([true, false, false]);
	});
});

test("refuses trace calls once a member's message joins an operator's run", async () => {
	await withCoworker(async ({ model, send }) => {
		let memberSettled: (() => Promise<void>) | undefined;
		let refused: TranscriptContext['messages'][number] | undefined;

		model.setResponses([
			async () => {
				memberSettled = await send(MEMBER);

				return callTrace();
			},
			(context) => {
				// Flue fixed the tools when the operator's run started.
				expect(mounted(context)).toBe(true);
				expect(JSON.stringify(context.messages)).toContain(MEMBER);

				return callTrace();
			},
			(context) => {
				refused = context.messages.at(-1);

				return reply();
			},
			fauxAssistantMessage('Done'),
		]);
		const settled = await send(OPERATOR);
		await settled();
		await memberSettled?.();

		expect(traceCalls).toBe(1);
		expect(refused).toMatchObject({ role: 'toolResult', toolName: TRACE_TOOL, isError: true });
	});
});
