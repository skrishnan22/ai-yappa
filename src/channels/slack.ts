// flue-blueprint: channel/slack@1
import { dispatch, getAgentInstance } from '@flue/runtime';
import { WebClient } from '@slack/web-api';
import type { Context, ExecutionContext } from 'hono';
import {
	createSlackChannel,
	type SlackChannel,
	type SlackEventCallbackPayload,
	type SlackThreadRef,
} from '@flue/slack';
import { Coworker } from '../agents/coworker.ts';
import type { ModelRoute } from '../agents/model-route.ts';
import { repoForChannel } from '../config.ts';
import type { CodexAuthControl } from '../integrations/codex-auth/codex-auth.ts';
import { errorMessage } from '../json.ts';
import { emitSemanticEvent } from '../observability.ts';
import type { PlanningStore } from '../planning/decision-log.ts';
import {
	decideAdmit,
	decideInvocation,
	isAddressed,
	isExternalSender,
	isTimeoutRetry,
	mentionsAuthorizedBot,
} from './admit.ts';
import type { SlackSignal } from './admit.ts';
import { handlePlanningInteraction, type PlanningContinuation } from './planning-interactions.ts';
import { handleSlashCommand } from './slash-command.ts';
import { getSlackClient, slackFetch, type SlackBotClient } from './slack-reply.ts';
import { loadThreadContext } from './thread-context.ts';
import { buildSignalAttributes, type SignalAttributes } from './signal-attributes.ts';
import type { ServerEnv } from '../env.ts';
import {
	type ConversationRuntime,
	modelRouteForDispatch,
	startConversation,
} from '../conversations/start.ts';

export type SlackRuntime = ConversationRuntime & {
	getAgentInstance: typeof getAgentInstance;
};

const defaultSlackRuntime: SlackRuntime = { dispatch, getAgentInstance };

// The sender's organization. In a Slack Connect channel only `user_team`
// counts, so a missing field fails closed; elsewhere every sender is a member
// and plain messages may carry only `team` (`@slack/types` omits `user_team`).
function isExternalEvent(
	payload: SlackEventCallbackPayload,
	event: { team?: string; user_team?: string },
): boolean {
	const sharedExternally = payload.is_ext_shared_channel === true;

	return isExternalSender({
		senderTeam: sharedExternally ? event.user_team : (event.user_team ?? event.team),
		workspaceTeam: payload.team_id,
		sharedExternally,
	});
}

async function conversationExistsInThread(runtime: SlackRuntime, id: string): Promise<boolean> {
	const existing = await runtime.getAgentInstance(Coworker, id);

	return existing !== null;
}

// Thread history is context for the agent, not a dispatch requirement.
// Without a client (no budget left) there is no history read at all.
async function dispatchAttributes(
	slack: SlackBotClient | undefined,
	thread: SlackThreadRef,
	eventId: string,
	userId: string | undefined,
	modelRoute: ModelRoute,
): Promise<SignalAttributes & { modelRoute: ModelRoute }> {
	let threadContext: string | undefined;

	if (slack) {
		try {
			threadContext = await loadThreadContext(slack, thread);
		} catch {
			// Dispatch without it.
		}
	}

	return { ...buildSignalAttributes(eventId, userId, threadContext), modelRoute };
}

// Slack redelivers an event not acked within 3 s, and ingress acks only after
// dispatch. Admission work and the history read share this budget, counted
// from admission start, which leaves about a second for dispatch.
const INGRESS_HISTORY_BUDGET_MS = 2000;

const PLANNING_HISTORY_DEADLINE_MS = 2000;

const INTERACTION_REQUEST_TIMEOUT_MS = 2000;

// No retries; rate limits fail instead of pausing the caller.
const FAIL_FAST = { retryConfig: { retries: 0 }, rejectRateLimitedCalls: true };

// For the history read only: one deadline, started here, bounds every page.
function historySlackClient({
	token,
	deadlineMs,
}: {
	token: string;
	deadlineMs: number;
}): SlackBotClient {
	const signal = AbortSignal.timeout(deadlineMs);

	return new WebClient(token, {
		fetch: (url, init) => slackFetch(url, { ...init, signal }),
		...FAIL_FAST,
	});
}

// Each call gets its own timeout, so a deferred card redraw never inherits a
// budget already spent on D1 work or earlier calls.
function interactionSlackClient(token: string): SlackBotClient {
	return new WebClient(token, {
		fetch: slackFetch,
		timeout: INTERACTION_REQUEST_TIMEOUT_MS,
		...FAIL_FAST,
	});
}

// A card decision continues an existing Coworker. No initialData: a
// continuation must never create a conversation.
async function continuePlanning({
	channel,
	env,
	codexAuth,
	runtime,
	continuation,
}: {
	channel: SlackChannel;
	env: ServerEnv;
	codexAuth: () => CodexAuthControl;
	runtime: SlackRuntime;
	continuation: PlanningContinuation;
}): Promise<void> {
	const { conversationId, eventId, userId, type, body } = continuation;

	// Usually runs under waitUntil, where a rejection is otherwise invisible.
	try {
		const thread = channel.parseInstanceId(conversationId);
		const modelRoute = await modelRouteForDispatch(codexAuth);

		const attributes = await dispatchAttributes(
			historySlackClient({ token: env.SLACK_BOT_TOKEN, deadlineMs: PLANNING_HISTORY_DEADLINE_MS }),
			thread,
			eventId,
			userId,
			modelRoute,
		);

		await runtime.dispatch(Coworker, {
			id: conversationId,
			idempotencyKey: eventId,
			message: { kind: 'signal', type, body, attributes },
		});
	} catch (error) {
		console.error(`[planning] Continuation ${eventId} failed: ${errorMessage(error)}`);

		throw error;
	}
}

// Hono throws when there is no execution context (Node, Vitest, `flue run`).
export function executionContextOf(c: Context): ExecutionContext | undefined {
	try {
		return c.executionCtx;
	} catch {
		return undefined;
	}
}

/** Without `planning` there is no interactions route and no planning silence. */
export function createSlackChannelForEnv(
	env: ServerEnv,
	codexAuth: () => CodexAuthControl,
	runtime: SlackRuntime = defaultSlackRuntime,
	planning?: PlanningStore,
) {
	// Annotated: the interactions handler refers back to `channel`.
	const channel: SlackChannel = createSlackChannel({
		signingSecret: env.SLACK_SIGNING_SECRET,

		commands({ payload }) {
			return handleSlashCommand(payload, codexAuth);
		},

		interactions: planning
			? ({ c, payload }) =>
					handlePlanningInteraction(payload, {
						store: planning,
						slack: interactionSlackClient(env.SLACK_BOT_TOKEN),
						workspaceTeamOf: (id) => channel.parseInstanceId(id).teamId,
						continueConversation: (continuation) =>
							continuePlanning({ channel, env, codexAuth, runtime, continuation }),
						defer: (work) => {
							const executionCtx = executionContextOf(c);

							if (!executionCtx) return work;
							executionCtx.waitUntil(work);

							return Promise.resolve();
						},
						now: () => new Date(),
					})
			: undefined,

		async events({ c, payload }) {
			if (payload.type !== 'event_callback') return;
			const timeoutRetry = isTimeoutRetry(c.req.raw.headers);

			switch (payload.event.type) {
				case 'app_mention': {
					const event = payload.event;
					await admitThread({
						channel,
						env,
						codexAuth,
						runtime,
						planning,
						thread: {
							teamId: payload.team_id,
							channelId: event.channel,
							threadTs: event.thread_ts ?? event.ts,
						},
						userId: event.user,
						external: isExternalEvent(payload, event),
						eventId: payload.event_id,
						text: event.text,
						signalType: 'slack.app_mention',
						timeoutRetry,
					});

					return;
				}

				case 'message': {
					const event = payload.event;

					if (event.subtype !== undefined) return;

					if (event.bot_id !== undefined) return;

					// Every DM is addressed to Yappa; a top-level DM starts its own thread.
					const direct = event.channel_type === 'im';

					if (!direct && event.thread_ts === undefined) return;

					// app_mention handles mentions in channels; it does not fire in DMs.
					if (!direct && mentionsAuthorizedBot(event.text ?? '', payload.authorizations)) return;
					await admitThread({
						channel,
						env,
						codexAuth,
						runtime,
						planning,
						thread: {
							teamId: payload.team_id,
							channelId: event.channel,
							threadTs: event.thread_ts ?? event.ts,
						},
						userId: event.user,
						external: isExternalEvent(payload, event),
						eventId: payload.event_id,
						text: event.text ?? '',
						signalType: direct ? 'slack.direct_message' : 'slack.message',
						timeoutRetry,
					});

					return;
				}

				default:
					return;
			}
		},
	});

	return channel;
}

async function admitThread({
	channel,
	env,
	codexAuth,
	runtime,
	planning,
	thread,
	userId,
	external,
	eventId,
	text,
	signalType,
	timeoutRetry,
}: {
	channel: SlackChannel;
	env: ServerEnv;
	codexAuth: () => CodexAuthControl;
	runtime: SlackRuntime;
	planning: PlanningStore | undefined;
	thread: SlackThreadRef;
	userId: string | undefined;
	external: boolean;
	eventId: string;
	text: string;
	signalType: SlackSignal;
	timeoutRetry: boolean;
}): Promise<void> {
	const admittedAt = Date.now();
	const id = channel.instanceId(thread);
	const repo = repoForChannel(thread.channelId);

	// Mentions check too: only the mention that creates a conversation reads
	// `$model:` / `$effort:`.
	const conversationExists = await conversationExistsInThread(runtime, id);

	async function refuse(
		kind: 'refuse-external' | 'bad-args' | 'model-unavailable',
		reply: string,
	): Promise<void> {
		emitSemanticEvent({
			event_name: 'slack_admission',
			outcome: 'refused',
			conversation_id: id,
			slack_event_id: eventId,
			signal_type: signalType,
			decision: kind,
		});

		if (timeoutRetry) return;
		await getSlackClient(env.SLACK_BOT_TOKEN).chat.postMessage({
			channel: thread.channelId,
			thread_ts: thread.threadTs,
			text: reply,
		});
	}

	// Read only for a reply that could otherwise continue the conversation.
	// An unreadable flag (D1 error, missing migration) counts as inactive:
	// one reply leaking into a session beats silencing every thread.
	let planningActive = false;

	if (!isAddressed(signalType) && conversationExists && planning) {
		try {
			planningActive = await planning.sessions.isActive(id);
		} catch (error) {
			console.error(`[planning] Session read failed for ${id}: ${errorMessage(error)}`);
		}
	}

	const decision = decideAdmit({
		signalType,
		external,
		repo,
		conversationExists,
		planningActive,
	});

	switch (decision.kind) {
		case 'refuse-external':
			await refuse(decision.kind, 'Yappa only works for members of this workspace.');

			return;
		case 'drop-untracked':
		case 'drop-planning':
			emitSemanticEvent({
				event_name: 'slack_admission',
				outcome: 'dropped',
				conversation_id: id,
				slack_event_id: eventId,
				signal_type: signalType,
				decision: decision.kind,
			});

			return;
		case 'dispatch': {
			const modelRoute = await modelRouteForDispatch(codexAuth);

			const invocation = decideInvocation({
				signalType,
				text,
				chatgptConnected: modelRoute === 'chatgpt',
				conversationExists,
			});

			if (invocation.kind !== 'proceed') {
				await refuse(invocation.kind, invocation.reply);

				return;
			}

			// AbortSignal.timeout(0) fires only on a later turn, after page 1 has gone out.
			const historyMs = INGRESS_HISTORY_BUDGET_MS - (Date.now() - admittedAt);

			const attributes = await dispatchAttributes(
				historyMs > 0
					? historySlackClient({ token: env.SLACK_BOT_TOKEN, deadlineMs: historyMs })
					: undefined,
				thread,
				eventId,
				userId,
				modelRoute,
			);

			try {
				const receipt = await startConversation({
					runtime,
					now: new Date(),
					start: {
						id,
						thread,
						startedBy: userId,
						repo: decision.repo,
						// Flue records this only when the dispatch creates the conversation.
						modelChoice: invocation.modelChoice,
						idempotencyKey: eventId,
						message: { type: signalType, body: invocation.body, attributes },
					},
				});

				emitSemanticEvent({
					event_name: 'slack_admission',
					outcome: receipt.deduplicated ? 'deduplicated' : 'dispatched',
					conversation_id: id,
					slack_event_id: eventId,
					signal_type: signalType,
					decision: decision.kind,
					submission_id: receipt.submissionId,
					agent_uid: receipt.uid,
				});
			} catch (error) {
				emitSemanticEvent({
					event_name: 'slack_admission',
					outcome: 'failed',
					conversation_id: id,
					slack_event_id: eventId,
					signal_type: signalType,
					decision: decision.kind,
				});
				throw error;
			}

			return;
		}

		default: {
			const _exhaustive: never = decision;

			return _exhaustive;
		}
	}
}
