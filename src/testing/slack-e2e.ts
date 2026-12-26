import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxProvider } from '@earendil-works/pi-ai';
import { dispatch, getAgentInstance, init } from '@flue/runtime';
import { sqlite, start } from '@flue/runtime/node';
import type { SlackInteractionPayload } from '@flue/slack';
import * as v from 'valibot';
import { vi } from 'vitest';
import { Coworker } from '../agents/coworker.ts';
import { coworkerModel } from '../agents/model-choice.ts';
import { createSlackChannelForEnv, type SlackRuntime } from '../channels/slack.ts';
import { __resetSlackClientForTests } from '../channels/slack-reply.ts';
import { modelAliases } from '../config.ts';
import type { CodexAuthControl } from '../integrations/codex-auth/codex-auth.ts';
import { INTEGRATION_CATALOG } from '../integrations/mcp-catalog.ts';
import { jsonValueSchema, type JsonValue } from '../json.ts';
import { createD1PlanningStore } from '../planning/d1-decision-log.ts';
import type { PlanningStore } from '../planning/decision-log.ts';
import { setPlanningStore } from '../planning/planning-store.ts';
import { setVisualRuntime, type VisualRuntime } from '../visuals/visual-runtime.ts';
import { openTestDatabase } from './d1.ts';

export const E2E_TEAM_ID = 'T_E2E';

export const E2E_BOT_USER_ID = 'U_YAPPA';

export const E2E_DEFAULT_CHANNEL = 'C_E2E_CHAT';

export const E2E_DEFAULT_USER = 'U_ALICE';

const SIGNING_SECRET = 'e2e-signing-secret';

const BOT_TOKEN = 'xoxb-e2e-token';

const UPLOAD_HOST = 'https://files.slack.test/upload/';

const uploadedFileListSchema = v.array(
	v.object({
		id: v.string(),
		title: v.optional(v.string()),
	}),
);

const dispatchInputSchema = v.object({ id: v.optional(v.string()) });

export type RecordedSlackCall = {
	method: string;
	params: Record<string, JsonValue>;
};

export type StoredSlackMessage = {
	ts: string;
	channel: string;
	threadTs: string;
	user: string;
	botId?: string;
	text: string;
	blocks?: JsonValue;
};

export type CompletedSlackUpload = {
	channelId: string;
	threadTs: string;
	files: { id: string; title?: string }[];
};

type FauxModelHandle = ReturnType<typeof fauxProvider>;

export type SlackE2eHarness = {
	readonly model: FauxModelHandle;
	readonly planningStore: PlanningStore | undefined;
	readonly dispatches: { id: string; submissionId: string }[];
	readonly requestedModels: string[];
	readonly slack: {
		readonly calls: RecordedSlackCall[];
		readonly openedViews: JsonValue[];
		readonly uploadedBytes: Map<string, Uint8Array>;
		readonly completedUploads: CompletedSlackUpload[];
		messagesInThread(threadTs: string, channel?: string): StoredSlackMessage[];
		seedThreadMessage(input: {
			text: string;
			channel?: string;
			threadTs?: string;
			ts?: string;
			user?: string;
		}): { threadTs: string; ts: string };
	};
	mention(input: {
		text: string;
		channel?: string;
		threadTs?: string;
		ts?: string;
		user?: string;
		eventId?: string;
	}): Promise<{ status: number; threadTs: string }>;
	replyInThread(input: {
		text: string;
		threadTs: string;
		channel?: string;
		ts?: string;
		user?: string;
		eventId?: string;
	}): Promise<{ status: number }>;
	sendInteraction(payload: SlackInteractionPayload): Promise<Response>;
	close(): Promise<void>;
};

function decodeSlackParam(key: string, value: string): JsonValue {
	if (key === 'blocks' || key === 'view' || key === 'files') {
		return v.parse(jsonValueSchema, JSON.parse(value));
	}

	if (key === 'unfurl_links' || key === 'unfurl_media') return value === 'true';

	return value;
}

function stringOrEmpty(value: JsonValue | undefined): string {
	return v.is(v.string(), value) ? value : '';
}

function requestUrl(input: string | URL | Request): string {
	if (v.is(v.string(), input)) return input;

	if (input instanceof URL) return input.href;

	return input.url;
}

function signedRequest(path: string, contentType: string, body: string): Request {
	const timestamp = Math.floor(Date.now() / 1000).toString();

	const signature = createHmac('sha256', SIGNING_SECRET)
		.update(`v0:${timestamp}:${body}`)
		.digest('hex');

	return new Request(new URL(path, 'https://slack-e2e.test'), {
		method: 'POST',
		headers: {
			'content-type': contentType,
			'x-slack-request-timestamp': timestamp,
			'x-slack-signature': `v0=${signature}`,
		},
		body,
	});
}

function openCodeModels(): { id: string }[] {
	const ids = new Set<string>();
	const defaultSpec = coworkerModel(undefined, false).specifier;
	const defaultId = defaultSpec.split('/')[1];

	if (defaultId) ids.add(defaultId);

	for (const alias of Object.values(modelAliases)) {
		if (alias.provider === 'opencode-go') ids.add(alias.modelId);
	}

	return [...ids].map((id) => ({ id }));
}

function channelKey(channel: string, ts: string): string {
	return `${channel}:${ts}`;
}

export async function createSlackE2eHarness({
	planning = false,
	visuals,
}: {
	planning?: boolean;
	visuals?: VisualRuntime;
} = {}): Promise<SlackE2eHarness> {
	let directory: string | undefined;
	let runtime: Awaited<ReturnType<typeof start>> | undefined;

	async function cleanup(): Promise<void> {
		const activeRuntime = runtime;
		runtime = undefined;

		try {
			await activeRuntime?.stop();
		} finally {
			setPlanningStore(undefined);
			setVisualRuntime(undefined);
			__resetSlackClientForTests();
			vi.unstubAllEnvs();
			vi.unstubAllGlobals();

			if (directory) {
				const dir = directory;
				directory = undefined;
				await rm(dir, { recursive: true, force: true });
			}
		}
	}

	try {
		vi.stubEnv('DAYTONA_API_KEY', 'e2e-daytona');
		vi.stubEnv('OPENCODE_API_KEY', 'e2e-opencode');
		vi.stubEnv('SLACK_SIGNING_SECRET', SIGNING_SECRET);
		vi.stubEnv('SLACK_BOT_TOKEN', BOT_TOKEN);
		vi.stubEnv('EXA_API_KEY', '');
		vi.stubEnv('PARALLEL_API_KEY', '');

		for (const entry of INTEGRATION_CATALOG) vi.stubEnv(entry.authEnv, '');

		directory = await mkdtemp(join(tmpdir(), 'slack-e2e-'));
		const database = join(directory, 'flue.db');

		const model = fauxProvider({
			provider: 'opencode-go',
			models: openCodeModels(),
		});

		const calls: RecordedSlackCall[] = [];
		const openedViews: JsonValue[] = [];
		const uploadedBytes = new Map<string, Uint8Array>();
		const completedUploads: CompletedSlackUpload[] = [];
		const threads = new Map<string, StoredSlackMessage[]>();
		const messagesByKey = new Map<string, StoredSlackMessage>();
		let nextSeq = 1;
		let nextFileSeq = 1;

		function nextTs(): string {
			const seq = String(nextSeq++).padStart(6, '0');

			return `1710000000.${seq}`;
		}

		function recordMessage(message: StoredSlackMessage): void {
			const threadKey = channelKey(message.channel, message.threadTs);
			const list = threads.get(threadKey) ?? [];
			list.push(message);
			threads.set(threadKey, list);
			messagesByKey.set(channelKey(message.channel, message.ts), message);
		}

		vi.stubGlobal(
			'fetch',
			vi.fn<typeof fetch>(async (input, initOptions) => {
				const url = requestUrl(input);

				if (url.startsWith(UPLOAD_HOST)) {
					const fileId = url.slice(UPLOAD_HOST.length);
					const buffer = await new Response(initOptions?.body).arrayBuffer();
					uploadedBytes.set(fileId, new Uint8Array(buffer));

					return new Response('ok', { status: 200 });
				}

				const parsed = new URL(url);

				if (!parsed.pathname.startsWith('/api/')) {
					throw new Error(`Unexpected network request in Slack E2E harness: ${url}`);
				}

				const method = parsed.pathname.slice('/api/'.length);
				const rawBody = await new Response(initOptions?.body).text();

				const params = Object.fromEntries(
					Array.from(new URLSearchParams(rawBody), ([key, value]) => [
						key,
						decodeSlackParam(key, value),
					]),
				);

				calls.push({ method, params });

				switch (method) {
					case 'chat.postMessage': {
						const ts = nextTs();
						const channel = stringOrEmpty(params.channel) || E2E_DEFAULT_CHANNEL;
						const threadTs = stringOrEmpty(params.thread_ts) || ts;
						const text = stringOrEmpty(params.text) || stringOrEmpty(params.markdown_text);

						recordMessage({
							ts,
							channel,
							threadTs,
							user: E2E_BOT_USER_ID,
							botId: 'B_YAPPA',
							text,
							blocks: params.blocks,
						});

						return Response.json({ ok: true, ts, channel });
					}

					case 'chat.update': {
						const channel = stringOrEmpty(params.channel);
						const ts = stringOrEmpty(params.ts);
						const existing = messagesByKey.get(channelKey(channel, ts));

						if (!existing) {
							return Response.json({ ok: false, error: 'message_not_found' });
						}

						existing.text = stringOrEmpty(params.text) || existing.text;

						if (params.blocks) existing.blocks = params.blocks;

						return Response.json({ ok: true, ts, channel });
					}

					case 'conversations.replies': {
						const channel = stringOrEmpty(params.channel);
						const ts = stringOrEmpty(params.ts);

						const history = (threads.get(channelKey(channel, ts)) ?? []).map((message) => ({
							ts: message.ts,
							thread_ts: message.threadTs,
							user: message.user,
							bot_id: message.botId,
							text: message.text,
						}));

						return Response.json({
							ok: true,
							messages: history,
							has_more: false,
							response_metadata: { next_cursor: '' },
						});
					}

					case 'views.open': {
						openedViews.push(params.view ?? null);

						return Response.json({ ok: true });
					}

					case 'files.getUploadURLExternal': {
						const fileId = `F_E2E_${nextFileSeq++}`;

						return Response.json({
							ok: true,
							file_id: fileId,
							upload_url: `${UPLOAD_HOST}${fileId}`,
						});
					}

					case 'files.completeUploadExternal': {
						const parsedFiles = v.safeParse(uploadedFileListSchema, params.files);
						const files = parsedFiles.success ? parsedFiles.output : [];

						completedUploads.push({
							channelId: stringOrEmpty(params.channel_id),
							threadTs: stringOrEmpty(params.thread_ts),
							files,
						});

						return Response.json({ ok: true, files });
					}

					default:
						return Response.json({ ok: true });
				}
			}),
		);

		let planningStore: PlanningStore | undefined;

		if (planning) {
			const db = await openTestDatabase();
			planningStore = createD1PlanningStore(db);
			setPlanningStore(planningStore);
		}

		if (visuals) setVisualRuntime(visuals);

		const requestedModels: string[] = [];

		const provider: typeof model.provider = {
			...model.provider,
			stream(selected, context, options) {
				requestedModels.push(`${selected.provider}/${selected.id}`);

				return model.provider.stream(selected, context, options);
			},
			streamSimple(selected, context, options) {
				requestedModels.push(`${selected.provider}/${selected.id}`);

				return model.provider.streamSimple(selected, context, options);
			},
		};

		runtime = await start({
			agents: [Coworker],
			db: sqlite(database),
			providers: [provider],
		});

		const dispatches: { id: string; submissionId: string }[] = [];
		const pending: { id: string; receipt: Awaited<ReturnType<typeof dispatch>> }[] = [];

		const trackedDispatch: typeof dispatch = async (...args) => {
			const receipt = await dispatch(...args);
			const parsedInput = v.safeParse(dispatchInputSchema, args[1]);
			const id = parsedInput.success ? parsedInput.output.id : undefined;

			if (id && !receipt.deduplicated) {
				dispatches.push({ id, submissionId: receipt.submissionId });
				pending.push({ id, receipt });
			}

			return receipt;
		};

		const slackRuntime: SlackRuntime = {
			getAgentInstance,
			dispatch: trackedDispatch,
		};

		const codexAuth: CodexAuthControl = {
			status: async () => ({ state: 'disconnected' }),
			startLogin: async () => ({
				state: 'pending_login',
				expires: 0,
				userCode: 'E2E-CODE',
				verificationUrl: 'https://example.test/verify',
			}),
			disconnect: async () => ({ revocation: 'none', cancelledLogin: false }),
		};

		const channel = createSlackChannelForEnv(
			{
				SLACK_SIGNING_SECRET: SIGNING_SECRET,
				SLACK_BOT_TOKEN: BOT_TOKEN,
				DAYTONA_API_KEY: 'e2e-daytona',
				OPENCODE_API_KEY: 'e2e-opencode',
			},
			() => codexAuth,
			slackRuntime,
			planningStore,
		);

		async function drain(): Promise<void> {
			while (pending.length > 0) {
				const next = pending.shift();

				if (!next) continue;
				await init(Coworker, { id: next.id }).read(next.receipt);
			}
		}

		let eventCounter = 1;

		return {
			model,
			planningStore,
			dispatches,
			requestedModels,
			slack: {
				calls,
				openedViews,
				uploadedBytes,
				completedUploads,
				messagesInThread(threadTs: string, channelId = E2E_DEFAULT_CHANNEL) {
					return [...(threads.get(channelKey(channelId, threadTs)) ?? [])];
				},
				seedThreadMessage({
					text,
					channel: channelId = E2E_DEFAULT_CHANNEL,
					threadTs,
					ts,
					user = E2E_DEFAULT_USER,
				}) {
					const messageTs = ts ?? nextTs();
					const rootTs = threadTs ?? messageTs;
					recordMessage({ ts: messageTs, channel: channelId, threadTs: rootTs, user, text });

					return { threadTs: rootTs, ts: messageTs };
				},
			},

			async mention({
				text,
				channel: channelId = E2E_DEFAULT_CHANNEL,
				threadTs,
				ts,
				user = E2E_DEFAULT_USER,
				eventId = `Ev_mention_${eventCounter++}`,
			}) {
				const messageTs = ts ?? nextTs();
				const rootTs = threadTs ?? messageTs;
				recordMessage({ ts: messageTs, channel: channelId, threadTs: rootTs, user, text });

				const payload = {
					type: 'event_callback',
					token: 'e2e-token',
					team_id: E2E_TEAM_ID,
					api_app_id: 'A_E2E',
					event_id: eventId,
					event_time: Math.floor(Date.now() / 1000),
					authorizations: [{ user_id: E2E_BOT_USER_ID, is_bot: true }],
					event: {
						type: 'app_mention',
						user,
						text,
						channel: channelId,
						ts: messageTs,
						thread_ts: threadTs,
						team: E2E_TEAM_ID,
					},
				};

				const response = await channel
					.route()
					.fetch(signedRequest('/events', 'application/json', JSON.stringify(payload)));

				await drain();

				return { status: response.status, threadTs: rootTs };
			},

			async replyInThread({
				text,
				threadTs,
				channel: channelId = E2E_DEFAULT_CHANNEL,
				ts,
				user = E2E_DEFAULT_USER,
				eventId = `Ev_reply_${eventCounter++}`,
			}) {
				const messageTs = ts ?? nextTs();
				recordMessage({ ts: messageTs, channel: channelId, threadTs, user, text });

				const payload = {
					type: 'event_callback',
					token: 'e2e-token',
					team_id: E2E_TEAM_ID,
					api_app_id: 'A_E2E',
					event_id: eventId,
					event_time: Math.floor(Date.now() / 1000),
					authorizations: [{ user_id: E2E_BOT_USER_ID, is_bot: true }],
					event: {
						type: 'message',
						channel_type: 'channel',
						user,
						text,
						channel: channelId,
						ts: messageTs,
						thread_ts: threadTs,
						team: E2E_TEAM_ID,
					},
				};

				const response = await channel
					.route()
					.fetch(signedRequest('/events', 'application/json', JSON.stringify(payload)));

				await drain();

				return { status: response.status };
			},

			async sendInteraction(payload) {
				const response = await channel
					.route()
					.fetch(
						signedRequest(
							'/interactions',
							'application/x-www-form-urlencoded',
							`payload=${encodeURIComponent(JSON.stringify(payload))}`,
						),
					);

				await drain();

				return response;
			},

			close: cleanup,
		};
	} catch (error) {
		await cleanup();
		throw error;
	}
}
