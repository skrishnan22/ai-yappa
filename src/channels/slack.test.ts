import { createHmac } from 'node:crypto';
import type { SlackViewSubmissionPayload } from '@flue/slack';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { decideModal } from '../planning/card-blocks.ts';
import { createD1PlanningStore } from '../planning/d1-decision-log.ts';
import type { DecisionLog, PlanningStore } from '../planning/decision-log.ts';
import { openTestDatabase } from '../testing/d1.ts';
import type { SlackRuntime } from './slack.ts';
import { createSlackChannelForEnv } from './slack.ts';
import { __resetSlackClientForTests } from './slack-reply.ts';
import { THREAD_CONTEXT_TRUNCATED_NOTE } from './thread-context.ts';
import { stringParam, stubSlackApi } from './testing/slack-api-stub.ts';
import type { CodexAuthControl } from '../integrations/codex-auth/codex-auth.ts';

type SlackEventPayload = {
	type: 'event_callback';
	token: string;
	team_id: string;
	api_app_id: string;
	event_id: string;
	event_time: number;
	is_ext_shared_channel?: boolean;
	authorizations?: { user_id: string; is_bot: boolean }[];
	event: {
		type: 'app_mention' | 'message';
		channel_type?: 'im' | 'channel';
		user: string;
		text: string;
		channel: string;
		ts: string;
		thread_ts?: string;
		user_team?: string;
		team?: string;
	};
};

const SIGNING_SECRET = 'test-signing-secret';

const CHANNEL_ID = 'C0BTJCJD69K';

const THREAD_TS = '1710000000.000001';

const THREAD_STARTER = 'U0BGR738WMC';

// Never on the old invoker allowlist: any workspace member may continue a thread.
const FOLLOW_UP_USER = 'U_FOLLOW_UP';

const WORKSPACE_TEAM = 'TTEAM';

const env = {
	SLACK_SIGNING_SECRET: SIGNING_SECRET,
	SLACK_BOT_TOKEN: 'xoxb-test',
	DAYTONA_API_KEY: 'dtn-test',
	OPENCODE_API_KEY: 'opencode-test',
};

const codexAuth = (): CodexAuthControl => ({
	status: async () => ({ state: 'disconnected' }),
	startLogin: async () => ({
		state: 'pending_login',
		expires: 0,
		userCode: 'test-code',
		verificationUrl: 'https://example.test/verify',
	}),
	disconnect: async () => ({ revocation: 'none', cancelledLogin: false }),
});

function signedEventRequest(payload: SlackEventPayload): Request {
	return signedRequest('/events', 'application/json', JSON.stringify(payload));
}

function signedInteractionRequest(payload: SlackViewSubmissionPayload): Request {
	return signedRequest(
		'/interactions',
		'application/x-www-form-urlencoded',
		`payload=${encodeURIComponent(JSON.stringify(payload))}`,
	);
}

function signedRequest(path: string, contentType: string, body: string): Request {
	const timestamp = Math.floor(Date.now() / 1000).toString();

	const signature = createHmac('sha256', SIGNING_SECRET)
		.update(`v0:${timestamp}:${body}`)
		.digest('hex');

	return new Request(new URL(path, 'https://example.test'), {
		method: 'POST',
		headers: {
			'content-type': contentType,
			'x-slack-request-timestamp': timestamp,
			'x-slack-signature': `v0=${signature}`,
		},
		body,
	});
}

function eventPayload({
	eventId,
	type,
	user,
	text,
	ts,
	userTeam,
	team,
	sharedExternally,
}: {
	eventId: string;
	type: 'app_mention' | 'message';
	user: string;
	text: string;
	ts: string;
	userTeam?: string;
	team?: string;
	sharedExternally?: boolean;
}): SlackEventPayload {
	const event: SlackEventPayload['event'] = {
		type,
		user,
		text,
		channel: CHANNEL_ID,
		ts,
	};

	if (type === 'message') event.thread_ts = THREAD_TS;

	if (userTeam) event.user_team = userTeam;

	if (team) event.team = team;

	return {
		type: 'event_callback',
		token: 'verification-token',
		team_id: WORKSPACE_TEAM,
		is_ext_shared_channel: sharedExternally,
		api_app_id: 'AAPP',
		event_id: eventId,
		event_time: 1710000000,
		event,
	};
}

function recordingRuntime(exists = true) {
	const dispatchRequests: Array<Parameters<SlackRuntime['dispatch']>[1]> = [];

	const runtime: SlackRuntime = {
		dispatch: async (_agent, request) => {
			dispatchRequests.push(request);

			return {
				submissionId: 'submission',
				acceptedAt: '2026-10-10T00:00:00.000Z',
				uid: 'uid',
			};
		},
		getAgentInstance: async () => (exists ? { id: 'instance', uid: 'uid' } : null),
	};

	return { runtime, dispatchRequests };
}

// Fake only setTimeout and the clock; setImmediate stays real, so real I/O
// (the signature check, D1) still runs. Drivers advance simulated time only
// while no real I/O is pending, so results do not depend on machine speed.
function useSimulatedTime(): void {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
	// Fake timers do not reach AbortSignal.timeout; route it through setTimeout.
	vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
		const controller = new AbortController();
		setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), ms);

		return controller.signal;
	});
}

// One real event-loop turn; simulated time does not move.
function realTurn(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

// Like workerd's fetch: a request rejects when its signal aborts, at once if it already has.
function rejectOnAbort<T>(init: RequestInit | undefined): Promise<T> {
	const signal = init?.signal;

	if (signal?.aborted) return Promise.reject(signal.reason);

	return new Promise<T>((_resolve, reject) => {
		signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
	});
}

// Resolves after `ms` of simulated time, or rejects when the request's signal aborts.
function slackLatency(ms: number, init: RequestInit | undefined): Promise<void> {
	const signal = init?.signal;

	if (signal?.aborted) return Promise.reject(signal.reason);

	return new Promise<void>((resolve, reject) => {
		const timer = setTimeout(resolve, ms);

		signal?.addEventListener(
			'abort',
			() => {
				clearTimeout(timer);
				reject(signal.reason);
			},
			{ once: true },
		);
	});
}

// Hono's fetch may return a Response or a Promise of one.
function settledFlag(response: Response | Promise<Response>): () => boolean {
	let settled = false;

	const settle = () => {
		settled = true;
	};

	Promise.resolve(response).then(settle, settle);

	return () => settled;
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	__resetSlackClientForTests();
});

describe('Slack ingress', () => {
	test('attributes a follow-up to its author rather than the thread starter', async () => {
		const { runtime, dispatchRequests } = recordingRuntime();
		stubSlackApi(async () => ({ ok: true, messages: [] }));

		const channel = createSlackChannelForEnv(env, codexAuth, runtime);

		const rootResponse = await channel.route().fetch(
			signedEventRequest(
				eventPayload({
					eventId: 'Ev-root',
					type: 'app_mention',
					user: THREAD_STARTER,
					text: '<@UBOT> start',
					ts: THREAD_TS,
				}),
			),
		);

		const followUpResponse = await channel.route().fetch(
			signedEventRequest(
				eventPayload({
					eventId: 'Ev-follow-up',
					type: 'message',
					user: FOLLOW_UP_USER,
					text: 'continue',
					ts: '1710000000.000002',
				}),
			),
		);

		expect(rootResponse.status).toBe(200);
		expect(followUpResponse.status).toBe(200);
		expect(dispatchRequests).toHaveLength(2);
		expect(dispatchRequests[0]?.message).toMatchObject({
			attributes: { eventId: 'Ev-root', userId: THREAD_STARTER },
		});
		expect(dispatchRequests[1]?.message).toMatchObject({
			attributes: { eventId: 'Ev-follow-up', userId: FOLLOW_UP_USER },
		});
	});

	describe('thread history deadline', () => {
		// Slack redelivers an event it has not seen acked by then.
		const SLACK_ACK_WINDOW_MS = 3000;

		type Timing = { admittedAt?: number; dispatchedAt?: number };

		// Records, in simulated time, when admission starts and when dispatch lands.
		function timedRuntime({ admissionMs = 0 }: { admissionMs?: number } = {}) {
			const { runtime, dispatchRequests } = recordingRuntime();
			const timing: Timing = {};

			const timed: SlackRuntime = {
				getAgentInstance: async (...args) => {
					timing.admittedAt ??= Date.now();

					if (admissionMs) await new Promise((resolve) => setTimeout(resolve, admissionMs));

					return runtime.getAgentInstance(...args);
				},
				dispatch: async (...args) => {
					timing.dispatchedAt = Date.now();

					return runtime.dispatch(...args);
				},
			};

			return { runtime: timed, dispatchRequests, timing };
		}

		// Simulated time stands still through the real signature check; from
		// admission on, only fake timers gate progress.
		async function mentionAndWait({
			runtime,
			timing,
		}: {
			runtime: SlackRuntime;
			timing: Timing;
		}): Promise<{ status: number; elapsedMs: number }> {
			const channel = createSlackChannelForEnv(env, codexAuth, runtime);

			const response = channel.route().fetch(
				signedEventRequest(
					eventPayload({
						eventId: 'Ev-history-deadline',
						type: 'app_mention',
						user: THREAD_STARTER,
						text: '<@UBOT> start',
						ts: THREAD_TS,
					}),
				),
			);

			const settled = settledFlag(response);

			while (timing.admittedAt === undefined && !settled()) await realTurn();

			// 10 s of simulated time is far past any deadline.
			for (let step = 0; step < 200 && timing.dispatchedAt === undefined; step++) {
				await vi.advanceTimersByTimeAsync(50);
			}

			const { admittedAt, dispatchedAt } = timing;

			if (admittedAt === undefined || dispatchedAt === undefined) {
				throw new Error('No dispatch within 10 s of simulated time');
			}

			return { status: (await response).status, elapsedMs: dispatchedAt - admittedAt };
		}

		test('dispatches without context when Slack never answers', async () => {
			useSimulatedTime();
			const { runtime, dispatchRequests, timing } = timedRuntime();
			let historyCalls = 0;

			vi.stubGlobal('fetch', (_input: string | URL, init?: RequestInit) => {
				historyCalls++;

				return rejectOnAbort<Response>(init);
			});

			const { status, elapsedMs } = await mentionAndWait({ runtime, timing });

			expect(status).toBe(200);
			expect(elapsedMs).toBeLessThan(SLACK_ACK_WINDOW_MS);
			expect(historyCalls).toBe(1);
			expect(dispatchRequests).toHaveLength(1);
			expect(dispatchRequests[0]?.message).not.toHaveProperty('attributes.threadContext');
		});

		test('dispatches the pages that arrived when the deadline cuts a page mid-body', async () => {
			useSimulatedTime();
			let unhandled = 0;

			const onUnhandled = () => {
				unhandled++;
			};

			process.on('unhandledRejection', onUnhandled);
			const { runtime, dispatchRequests, timing } = timedRuntime();
			let historyCalls = 0;

			vi.stubGlobal('fetch', (_input: string | URL, init?: RequestInit) => {
				historyCalls++;

				if (historyCalls === 1) {
					return Promise.resolve(
						Response.json({
							ok: true,
							messages: [
								{ user: THREAD_STARTER, text: 'please fix the login' },
								{ user: FOLLOW_UP_USER, text: 'it 500s' },
							],
							response_metadata: { next_cursor: 'page-2' },
						}),
					);
				}

				// Headers arrive; the body stalls until the deadline errors it.
				const signal = init?.signal;

				const body = new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new TextEncoder().encode('{"ok":true,"messages":['));

						if (signal?.aborted) controller.error(signal.reason);
						signal?.addEventListener('abort', () => controller.error(signal.reason), {
							once: true,
						});
					},
				});

				return Promise.resolve(
					new Response(body, { headers: { 'content-type': 'application/json' } }),
				);
			});

			try {
				const { status, elapsedMs } = await mentionAndWait({ runtime, timing });

				// Unhandled rejections are reported on later real turns.
				for (let turn = 0; turn < 10; turn++) await realTurn();

				expect(status).toBe(200);
				expect(elapsedMs).toBeLessThan(SLACK_ACK_WINDOW_MS);
				expect(historyCalls).toBe(2);
				expect(unhandled).toBe(0);
				expect(dispatchRequests[0]?.message).toMatchObject({
					attributes: {
						threadContext: `<@${THREAD_STARTER}>: please fix the login\n<@${FOLLOW_UP_USER}>: it 500s\n${THREAD_CONTEXT_TRUNCATED_NOTE}`,
					},
				});
			} finally {
				process.off('unhandledRejection', onUnhandled);
			}
		});

		test('skips the history read once admission has spent the budget', async () => {
			useSimulatedTime();
			const { runtime, dispatchRequests, timing } = timedRuntime({ admissionMs: 2500 });
			let historyCalls = 0;

			vi.stubGlobal('fetch', (_input: string | URL, init?: RequestInit) => {
				historyCalls++;

				return rejectOnAbort<Response>(init);
			});

			const { status, elapsedMs } = await mentionAndWait({ runtime, timing });

			expect(status).toBe(200);
			expect(elapsedMs).toBe(2500);
			expect(historyCalls).toBe(0);
			expect(dispatchRequests[0]?.message).not.toHaveProperty('attributes.threadContext');
		});

		test('counts slow admission work against the budget', async () => {
			useSimulatedTime();
			const { runtime, dispatchRequests, timing } = timedRuntime({ admissionMs: 1500 });

			vi.stubGlobal('fetch', (_input: string | URL, init?: RequestInit) =>
				rejectOnAbort<Response>(init),
			);

			const { status, elapsedMs } = await mentionAndWait({ runtime, timing });

			expect(status).toBe(200);
			expect(elapsedMs).toBeLessThan(SLACK_ACK_WINDOW_MS);
			expect(dispatchRequests).toHaveLength(1);
		});
	});

	test('leaves model arguments untouched on a later app mention', async () => {
		const { runtime, dispatchRequests } = recordingRuntime();
		stubSlackApi(async () => ({ ok: true, messages: [] }));

		const channel = createSlackChannelForEnv(env, codexAuth, runtime);

		const response = await channel.route().fetch(
			signedEventRequest(
				eventPayload({
					eventId: 'Ev-later-mention',
					type: 'app_mention',
					user: THREAD_STARTER,
					text: '<@UBOT> $model:luna continue',
					ts: THREAD_TS,
				}),
			),
		);

		expect(response.status).toBe(200);
		expect(dispatchRequests).toHaveLength(1);
		expect(dispatchRequests[0]?.message).toMatchObject({
			body: '<@UBOT> $model:luna continue',
		});
	});

	describe('Slack Connect', () => {
		test.each([
			{
				name: 'refuses a mention from another organization',
				payload: eventPayload({
					eventId: 'Ev-external-mention',
					type: 'app_mention',
					user: 'U_EXTERNAL',
					text: '<@UBOT> start',
					ts: THREAD_TS,
					userTeam: 'T_OTHER',
					sharedExternally: true,
				}),
				dispatched: 0,
				refusalText: 'members of this workspace',
			},
			{
				name: 'refuses an external reply in a thread that has a Coworker',
				payload: eventPayload({
					eventId: 'Ev-external-reply',
					type: 'message',
					user: 'U_EXTERNAL',
					text: 'continue',
					ts: '1710000000.000002',
					userTeam: 'T_OTHER',
					sharedExternally: true,
				}),
				dispatched: 0,
				refusalText: '',
			},
			{
				name: 'refuses a shared-channel mention that names no sender team',
				payload: eventPayload({
					eventId: 'Ev-unknown-team',
					type: 'app_mention',
					user: 'U_UNKNOWN',
					text: '<@UBOT> start',
					ts: THREAD_TS,
					sharedExternally: true,
				}),
				dispatched: 0,
				refusalText: '',
			},
			{
				name: 'does not trust `team` in place of `user_team` in a shared channel',
				payload: eventPayload({
					eventId: 'Ev-team-only',
					type: 'app_mention',
					user: 'U_UNKNOWN',
					text: '<@UBOT> start',
					ts: THREAD_TS,
					team: WORKSPACE_TEAM,
					sharedExternally: true,
				}),
				dispatched: 0,
				refusalText: '',
			},
			{
				name: 'admits a member whose plain message names only `team` outside Slack Connect',
				payload: eventPayload({
					eventId: 'Ev-team-member',
					type: 'message',
					user: FOLLOW_UP_USER,
					text: 'continue',
					ts: '1710000000.000002',
					team: WORKSPACE_TEAM,
				}),
				dispatched: 1,
				refusalText: undefined,
			},
			{
				name: 'admits a workspace member in a shared channel',
				payload: eventPayload({
					eventId: 'Ev-member-shared',
					type: 'app_mention',
					user: FOLLOW_UP_USER,
					text: '<@UBOT> start',
					ts: THREAD_TS,
					userTeam: WORKSPACE_TEAM,
					sharedExternally: true,
				}),
				dispatched: 1,
				refusalText: undefined,
			},
		])('$name', async ({ payload, dispatched, refusalText }) => {
			const { runtime, dispatchRequests } = recordingRuntime();
			const calls = stubSlackApi(async () => ({ ok: true, messages: [] }));
			const channel = createSlackChannelForEnv(env, codexAuth, runtime);
			const response = await channel.route().fetch(signedEventRequest(payload));
			const refusals = calls.filter((call) => call.method === 'chat.postMessage');

			expect(response.status).toBe(200);
			expect(dispatchRequests).toHaveLength(dispatched);
			expect(refusals).toHaveLength(refusalText === undefined ? 0 : 1);
			expect(refusals[0] ? stringParam(refusals[0], 'text') : '').toContain(refusalText ?? '');
		});
	});

	describe('planning threads', () => {
		// Only the session flag is read on the events path.
		function planningWithSession(isActive: () => boolean): PlanningStore {
			const unused = async (): Promise<never> => {
				throw new Error('not used on the events path');
			};

			return {
				log: {
					ask: unused,
					latest: unused,
					decide: unused,
					reopen: unused,
					reword: unused,
					listCards: unused,
				},
				sessions: { start: unused, end: unused, isActive: async () => isActive() },
			};
		}

		const reply = (eventId: string) =>
			eventPayload({
				eventId,
				type: 'message',
				user: FOLLOW_UP_USER,
				text: 'what about caching?',
				ts: '1710000000.000002',
			});

		// A missing migration or a D1 error must not silence every thread.
		test('an unreadable session flag lets the reply through', async () => {
			const { runtime, dispatchRequests } = recordingRuntime();

			stubSlackApi(async () => ({ ok: true, messages: [] }));

			const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

			const planning = planningWithSession(() => {
				throw new Error('no such table: planning_sessions');
			});

			const channel = createSlackChannelForEnv(env, codexAuth, runtime, planning);

			const response = await channel.route().fetch(signedEventRequest(reply('Ev-unreadable')));

			expect(response.status).toBe(200);
			expect(dispatchRequests).toHaveLength(1);
			expect(logged).toHaveBeenCalledOnce();
			logged.mockRestore();
		});

		test('an unmentioned reply is quiet during a session and dispatched once it ends', async () => {
			const { runtime, dispatchRequests } = recordingRuntime();
			const calls = stubSlackApi(async () => ({ ok: true, messages: [] }));
			let active = true;
			const planning = planningWithSession(() => active);
			const channel = createSlackChannelForEnv(env, codexAuth, runtime, planning);

			const quietResponse = await channel.route().fetch(signedEventRequest(reply('Ev-during')));
			expect(quietResponse.status).toBe(200);
			expect(dispatchRequests).toHaveLength(0);
			expect(calls.filter((call) => call.method === 'chat.postMessage')).toHaveLength(0);

			active = false;
			await channel.route().fetch(signedEventRequest(reply('Ev-after')));

			expect(dispatchRequests).toHaveLength(1);
			expect(dispatchRequests[0]?.message).toMatchObject({
				attributes: { eventId: 'Ev-after' },
			});
		});

		test('a mention during a session is dispatched', async () => {
			const { runtime, dispatchRequests } = recordingRuntime();
			stubSlackApi(async () => ({ ok: true, messages: [] }));
			const planning = planningWithSession(() => true);
			const channel = createSlackChannelForEnv(env, codexAuth, runtime, planning);

			const response = await channel.route().fetch(
				signedEventRequest(
					eventPayload({
						eventId: 'Ev-mention-during',
						type: 'app_mention',
						user: FOLLOW_UP_USER,
						text: '<@UBOT> stop and summarise',
						ts: '1710000000.000003',
					}),
				),
			);

			expect(response.status).toBe(200);
			expect(dispatchRequests).toHaveLength(1);
		});

		test.each(['available', 'rate-limited', 'unresponsive'])(
			'a decide submission continues when Slack history is %s',
			async (history) => {
				const { runtime, dispatchRequests } = recordingRuntime();
				stubSlackApi(async () => ({ ok: true, messages: [] }));
				const network = globalThis.fetch;

				vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) => {
					if (String(input).endsWith('/conversations.replies') && history !== 'available') {
						if (history === 'rate-limited') {
							return Promise.resolve(
								new Response('', { status: 429, headers: { 'retry-after': '60' } }),
							);
						}

						return new Promise<Response>((_resolve, reject) => {
							init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
								once: true,
							});
						});
					}

					return network(input, init);
				});
				const db = await openTestDatabase();
				const planning = createD1PlanningStore(db);
				const channel = createSlackChannelForEnv(env, codexAuth, runtime, planning);

				const conversationId = channel.instanceId({
					teamId: WORKSPACE_TEAM,
					channelId: CHANNEL_ID,
					threadTs: THREAD_TS,
				});

				await planning.log.ask({
					cardId: 'card-1',
					messageTs: '1710000000.000010',
					conversationId,
					channelId: CHANNEL_ID,
					threadTs: THREAD_TS,
					question: 'Which database?',
					recommendation: 'D1',
					choices: [
						{ id: 'pg', label: 'Postgres' },
						{ id: 'd1', label: 'D1' },
					],
					createdAt: '2026-10-10T10:00:00.000Z',
				});
				const [card] = await planning.log.listCards(conversationId);

				const view = {
					...decideModal(card!),
					state: {
						values: {
							choice: { choice: { selected_option: { value: 'd1' } } },
							custom: { custom: { value: null } },
							reasoning: { reasoning: { value: 'No server to run' } },
						},
					},
				};

				const response = await channel.route().fetch(
					signedInteractionRequest({
						type: 'view_submission',
						team: { id: WORKSPACE_TEAM },
						user: { id: FOLLOW_UP_USER, name: 'maya', team_id: WORKSPACE_TEAM },
						api_app_id: 'AAPP',
						view,
					}),
				);

				expect(response.status).toBe(200);
				expect((await planning.log.latest('card-1'))?.decision).toMatchObject({
					choiceId: 'd1',
					decidedBy: FOLLOW_UP_USER,
				});
				expect(dispatchRequests).toHaveLength(1);
				expect(dispatchRequests[0]).not.toHaveProperty('initialData');
				expect(dispatchRequests[0]).toMatchObject({
					id: conversationId,
					message: {
						kind: 'signal',
						type: 'planning.decision',
						attributes: { modelRoute: 'opencode-go', userId: FOLLOW_UP_USER },
					},
				});
			},
		);

		// A remote D1: each read or write the Decide path makes first waits `ms` of
		// simulated time. `started` turns true on the first call; `pending` counts
		// real D1 calls in flight, so the driver can hold simulated time still.
		function slowLog(log: DecisionLog, ms: number) {
			let started = false;
			let pending = 0;

			async function slow<T>(call: () => Promise<T>): Promise<T> {
				started = true;
				await new Promise((resolve) => setTimeout(resolve, ms));
				pending++;

				try {
					return await call();
				} finally {
					pending--;
				}
			}

			return {
				log: {
					...log,
					latest: (cardId) => slow(() => log.latest(cardId)),
					decide: (decision) => slow(() => log.decide(decision)),
					listCards: (conversationId) => slow(() => log.listCards(conversationId)),
				} satisfies DecisionLog,
				started: () => started,
				pending: () => pending,
			};
		}

		// Submits a decision on a fresh card, with D1 at `d1Ms` per query and Slack
		// served by `slack`, and drives simulated time until the interaction settles.
		async function decideOnSlowServices({
			slack,
			d1Ms,
		}: {
			slack: (input: string | URL, init?: RequestInit) => Promise<Response>;
			d1Ms: number;
		}) {
			const { runtime, dispatchRequests } = recordingRuntime();
			const warn = vi.spyOn(console, 'warn');
			vi.stubGlobal('fetch', slack);
			const db = await openTestDatabase();
			const planning = createD1PlanningStore(db);
			const slow = slowLog(planning.log, d1Ms);

			const channel = createSlackChannelForEnv(env, codexAuth, runtime, {
				...planning,
				log: slow.log,
			});

			const conversationId = channel.instanceId({
				teamId: WORKSPACE_TEAM,
				channelId: CHANNEL_ID,
				threadTs: THREAD_TS,
			});

			await planning.log.ask({
				cardId: 'card-1',
				messageTs: '1710000000.000010',
				conversationId,
				channelId: CHANNEL_ID,
				threadTs: THREAD_TS,
				question: 'Which database?',
				recommendation: 'D1',
				choices: [
					{ id: 'pg', label: 'Postgres' },
					{ id: 'd1', label: 'D1' },
				],
				createdAt: '2026-10-10T10:00:00.000Z',
			});
			const [card] = await planning.log.listCards(conversationId);

			const view = {
				...decideModal(card!),
				state: {
					values: {
						choice: { choice: { selected_option: { value: 'd1' } } },
						custom: { custom: { value: null } },
						reasoning: { reasoning: { value: 'No server to run' } },
					},
				},
			};

			useSimulatedTime();

			const pending = channel.route().fetch(
				signedInteractionRequest({
					type: 'view_submission',
					team: { id: WORKSPACE_TEAM },
					user: { id: FOLLOW_UP_USER, name: 'maya', team_id: WORKSPACE_TEAM },
					api_app_id: 'AAPP',
					view,
				}),
			);

			const settled = settledFlag(pending);

			// Simulated time stands still through the real signature check.
			while (!slow.started() && !settled()) await realTurn();

			// 20 s of simulated time; it stands still while a real D1 call is in flight.
			for (let step = 0; step < 400 && !settled(); step++) {
				while (slow.pending() > 0) await realTurn();
				await vi.advanceTimersByTimeAsync(50);
			}

			if (!settled()) throw new Error('Interaction did not settle within 20 s of simulated time');

			return { response: await pending, dispatchRequests, warn };
		}

		test('a decide submission redraws the card when Slack and D1 are slow', async () => {
			const updatedCards: string[] = [];

			// 500 ms per query: latest, decide and listCards put the redraw's update
			// past a deadline shared from the start of the interaction.
			const { response, dispatchRequests, warn } = await decideOnSlowServices({
				d1Ms: 500,
				// Slack at 800 ms of simulated time per call.
				slack: async (input, init) => {
					const method = new URL(String(input)).pathname.replace('/api/', '');

					await slackLatency(800, init);

					if (method === 'chat.update') {
						const text = await new Response(init?.body).text();
						updatedCards.push(new URLSearchParams(text).get('ts') ?? '');
					}

					return Response.json({ ok: true, messages: [] });
				},
			});

			expect(response.status).toBe(200);
			expect(dispatchRequests).toHaveLength(1);
			expect(updatedCards).toContain('1710000000.000010');
			expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('redraw failed'));
		});

		test('a hung card redraw aborts after its own 2 s timeout', async () => {
			let updateStartedAt: number | undefined;
			let updateAbortedAt: number | undefined;

			const { response, dispatchRequests, warn } = await decideOnSlowServices({
				d1Ms: 0,
				slack: async (input, init) => {
					if (!String(input).endsWith('/chat.update'))
						return Response.json({ ok: true, messages: [] });

					updateStartedAt = Date.now();

					try {
						return await rejectOnAbort<Response>(init);
					} finally {
						updateAbortedAt = Date.now();
					}
				},
			});

			expect(response.status).toBe(200);
			expect(dispatchRequests).toHaveLength(1);
			expect(updateStartedAt).toBeDefined();
			expect(updateAbortedAt! - updateStartedAt!).toBe(2000);
			expect(warn).toHaveBeenCalledWith(expect.stringContaining('redraw failed'));
		});
	});
});

describe('direct messages and channels without a default repo', () => {
	const DM_CHANNEL = 'D0DIRECT';

	const DM_TS = '1710000100.000001';

	function dmPayload(eventId: string, text: string, threadTs?: string): SlackEventPayload {
		const event: SlackEventPayload['event'] = {
			type: 'message',
			channel_type: 'im',
			user: FOLLOW_UP_USER,
			text,
			channel: DM_CHANNEL,
			ts: DM_TS,
		};

		if (threadTs) event.thread_ts = threadTs;

		return {
			type: 'event_callback',
			token: 'verification-token',
			team_id: WORKSPACE_TEAM,
			api_app_id: 'AAPP',
			event_id: eventId,
			event_time: 1710000000,
			authorizations: [{ user_id: 'UBOT', is_bot: true }],
			event,
		};
	}

	async function deliver(payload: SlackEventPayload, exists: boolean) {
		const { runtime, dispatchRequests } = recordingRuntime(exists);
		stubSlackApi(async () => ({ ok: true, messages: [] }));
		const channel = createSlackChannelForEnv(env, codexAuth, runtime);
		await channel.route().fetch(signedEventRequest(payload));

		return dispatchRequests;
	}

	test('a top-level DM starts a conversation with no repo', async () => {
		const requests = await deliver(dmPayload('Ev-dm', 'what is new in AI?'), false);

		expect(requests).toHaveLength(1);

		expect(requests[0]?.initialData).toMatchObject({
			channelId: DM_CHANNEL,
			threadTs: DM_TS,
			repo: undefined,
		});

		expect(requests[0]?.message).toMatchObject({ type: 'slack.direct_message' });
	});

	test('a DM that mentions the bot is still dispatched', async () => {
		const requests = await deliver(dmPayload('Ev-dm-mention', '<@UBOT> hi'), false);

		expect(requests).toHaveLength(1);
	});

	test('a reply in a DM thread continues that conversation', async () => {
		const requests = await deliver(
			dmPayload('Ev-dm-reply', 'more please', '1710000000.000009'),
			true,
		);

		expect(requests).toHaveLength(1);
		expect(requests[0]?.initialData).toMatchObject({ threadTs: '1710000000.000009' });
	});

	test('an external DM is refused', async () => {
		const payload = dmPayload('Ev-dm-external', 'hi');
		payload.event.user_team = 'TOTHER';

		const requests = await deliver(payload, false);

		expect(requests).toHaveLength(0);
	});

	test('a mention in a channel with no default repo dispatches without one', async () => {
		const payload = eventPayload({
			eventId: 'Ev-unbound',
			type: 'app_mention',
			user: THREAD_STARTER,
			text: '<@UBOT> hi',
			ts: THREAD_TS,
		});

		payload.event.channel = 'C0UNBOUND';

		const requests = await deliver(payload, false);

		expect(requests).toHaveLength(1);
		expect(requests[0]?.initialData).toMatchObject({ channelId: 'C0UNBOUND', repo: undefined });
	});
});
