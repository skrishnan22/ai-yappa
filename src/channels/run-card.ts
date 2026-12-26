import { type KnownBlock, WebAPIRateLimitedError, WebClient } from '@slack/web-api';
import * as v from 'valibot';
import { jsonObjectSchema, jsonValueSchema, type JsonValue } from '../json.ts';
import { blocks as blockList, clip, context, escapeMrkdwn, section } from './block-kit.ts';
import { type SlackBotClient, slackFetch } from './slack-reply.ts';

export type CardStatus = 'queued' | 'hydrating' | 'working' | 'completed' | 'failed' | 'aborted';

export type RunCardState = {
	submissionId: string;
	messageTs: string | null;
	status: CardStatus;
	step: string;
	startedAt: number;
	branchUrl?: string;
	prUrl?: string;
	notifyPosted?: boolean;
	/** Model label (`provider/model`, plus any fallback or correction), stamped from bindRunCard. */
	model?: string;
	/** Reasoning effort from useModel options, stamped from bindRunCard. */
	thinkingLevel?: string;
	/** No model was picked at thread start; the card hints at `$model:` for new threads. */
	modelIsDefault?: boolean;
};

export type CardEvent =
	| { type: 'submission_queued'; submissionId: string }
	| { type: 'submission_running'; submissionId: string }
	| { type: 'hydration'; phase: 'start' | 'done'; skipped?: boolean }
	| { type: 'tool_start'; submissionId: string; toolName: string }
	| { type: 'tool'; submissionId: string; toolName: string; isError?: boolean; result?: JsonValue }
	| {
			type: 'submission_settled';
			submissionId: string;
			outcome: 'completed' | 'failed' | 'aborted';
			error?: string;
	  };

export type RoutedCardEvent = CardEvent & { readonly instanceId: string };

export type CardApply = {
	state: RunCardState;
	notify?: string;
};

const STEP_BY_TOOL = {
	read_github_issue: 'Reading GitHub issue',
	read_github_repo: 'Reading repository metadata',
	create_working_branch: 'Creating working branch',
	checkpoint_working_branch: 'Checkpointing working branch',
	open_pull_request: 'Opening pull request',
	reply_in_slack_thread: 'Replying in thread',
	ask_decision: 'Posting a decision card',
	reword_decision: 'Rewording a decision card',
	list_decisions: 'Reading decisions',
	end_planning: 'Summarizing decisions',
	bash: 'Running a command',
	read: 'Reading a file',
	write: 'Editing files',
	edit: 'Editing files',
	grep: 'Searching the workspace',
	glob: 'Searching the workspace',
} as const;

type SlackBlock = KnownBlock;

type SlackCardPort = {
	post(args: {
		channel: string;
		threadTs: string;
		text: string;
		blocks: SlackBlock[];
	}): Promise<{ ts: string | null }>;
	update(args: { channel: string; ts: string; text: string; blocks: SlackBlock[] }): Promise<void>;
	notify(args: { channel: string; threadTs: string; text: string }): Promise<void>;
};

type CardHandle = {
	channelId: string;
	threadTs: string;
	token?: string;
	state: RunCardState | null;
	persist: (state: RunCardState) => void;
	chain: Promise<void>;
	model?: string;
	thinkingLevel?: string;
	modelIsDefault?: boolean;
	/** The card has changes Slack has not shown yet. */
	dirty: boolean;
	/** `now` of the latest delivered event; a coalesced update renders its elapsed time. */
	lastEventAt: number;
	/** Earliest `Date.now()` for the next card write that is not a settlement. */
	nextWriteAt: number;
	/** Intermediate writes that failed in a row; each retry backs off further. */
	failedWrites: number;
	flushTimer?: ReturnType<typeof setTimeout>;
};

// chat.update is Tier 3 (about 50 a minute per workspace, shared by every
// conversation). Between writes only the latest card state is kept.
const CARD_WRITE_INTERVAL_MS = 2_000;

// A failed intermediate write is retried by a flush after 2, 4, 8, 16, then
// 32 seconds (or a rate limit's retry-after). After that no flush is
// scheduled; the next event writes on the normal interval, or the settlement
// carries the state.
const MAX_FLUSH_RETRIES = 5;

// The settled card retries inside its own delivery, so no timer outlives the
// run: up to 4 attempts, waiting 2, 4, then 8 seconds, or a rate limit's
// retry-after capped at 30 seconds.
const SETTLE_ATTEMPTS = 4;

const MAX_SETTLE_WAIT_MS = 30_000;

const handles = new Map<string, CardHandle>();

type SubmissionBoundaryEvent = Extract<
	RoutedCardEvent,
	{ type: 'submission_queued' | 'submission_running' }
>;

type PendingBoundary = { event: SubmissionBoundaryEvent; now: number };

// Slack truncates message text past 40,000 characters; stack traces can be longer.
const FAILURE_NOTIFY_MAX_CHARS = 3_000;

const MAX_PENDING_CONVERSATIONS = 128;

const MAX_PENDING_BOUNDARIES_PER_CONVERSATION = 8;

const pendingBoundaries = new Map<string, PendingBoundary[]>();

export function bindRunCard(args: {
	instanceId: string;
	channelId: string;
	threadTs: string;
	token?: string;
	state: RunCardState | null;
	persist: (state: RunCardState) => void;
	model?: string;
	thinkingLevel?: string;
	modelIsDefault?: boolean;
}): void {
	let handle = handles.get(args.instanceId);

	if (handle === undefined) {
		handle = {
			...args,
			chain: Promise.resolve(),
			dirty: false,
			lastEventAt: 0,
			nextWriteAt: 0,
			failedWrites: 0,
		};
		handles.set(args.instanceId, handle);
		const pending = pendingBoundaries.get(args.instanceId);

		if (pending !== undefined) {
			pendingBoundaries.delete(args.instanceId);

			for (const boundary of pending) {
				enqueueOnHandle(handle, boundary.event, boundary.now);
			}
		}

		return;
	}

	handle.channelId = args.channelId;
	handle.threadTs = args.threadTs;
	handle.token = args.token;
	handle.persist = args.persist;
	handle.model = args.model;
	handle.thinkingLevel = args.thinkingLevel;
	handle.modelIsDefault = args.modelIsDefault;

	if (handle.state === null && args.state !== null) {
		handle.state = args.state;

		return;
	}

	if (
		handle.state !== null &&
		args.state !== null &&
		handle.state.submissionId === args.state.submissionId &&
		handle.state.messageTs === null &&
		args.state.messageTs
	) {
		handle.state = { ...handle.state, messageTs: args.state.messageTs };
	}
}

export function __resetRunCardForTests(): void {
	for (const handle of handles.values()) clearTimeout(handle.flushTimer);
	handles.clear();
	cardClient = undefined;
	pendingBoundaries.clear();
}

export function publishCardEvent(event: RoutedCardEvent, now = Date.now()): Promise<void> {
	const handle = handles.get(event.instanceId);

	if (handle === undefined) {
		if (isSubmissionBoundary(event)) {
			const pending = pendingBoundaries.get(event.instanceId) ?? [];

			if (pending.length === 0 && pendingBoundaries.size >= MAX_PENDING_CONVERSATIONS) {
				const oldestInstanceId = pendingBoundaries.keys().next().value;

				if (oldestInstanceId !== undefined) pendingBoundaries.delete(oldestInstanceId);
			}

			if (pending.length >= MAX_PENDING_BOUNDARIES_PER_CONVERSATION) pending.shift();
			pending.push({ event, now });
			pendingBoundaries.delete(event.instanceId);
			pendingBoundaries.set(event.instanceId, pending);
		}

		return Promise.resolve();
	}

	enqueueOnHandle(handle, event, now);

	return handle.chain;
}

function enqueueOnHandle(handle: CardHandle, event: RoutedCardEvent, now: number): void {
	const deliver = () => deliverCardEvent(event, now);

	handle.chain = handle.chain.then(deliver, deliver);
}

async function deliverCardEvent(event: RoutedCardEvent, now: number): Promise<void> {
	const handle = handles.get(event.instanceId);

	if (!handle) return;
	const applied = applyCardEvent(handle.state, event, now);

	if (!applied) return;
	const nextState = withModelRoute(applied.state, handle);
	const changed = cardChanged(handle.state, nextState);

	if (!changed && !applied.notify && !handle.dirty) return;

	// A new submission's card starts clean of the previous card's failures.
	if (handle.state?.submissionId !== nextState.submissionId) {
		handle.failedWrites = 0;
		handle.nextWriteAt = 0;
	}

	handle.state = nextState;
	handle.lastEventAt = now;

	if (changed) handle.dirty = true;

	await syncCard(handle, applied.notify);
}

// Writes the latest state to Slack. A settlement writes at once and retries
// until it lands; any other change waits for the write interval, changes made
// while it waits collapse into one write, and a failed write is dropped.
async function syncCard(handle: CardHandle, notify: string | undefined): Promise<void> {
	const state = handle.state;

	if (!state || (!handle.dirty && !notify)) return;
	const settling = Boolean(notify) || isTerminal(state.status);
	const port = handle.token ? slackCardPort(handle.token) : undefined;

	if (!port) {
		clearTimeout(handle.flushTimer);
		handle.flushTimer = undefined;
		handle.dirty = false;
		handle.persist(state);

		return;
	}

	if (!settling && Date.now() < handle.nextWriteAt) {
		scheduleFlush(handle);
		handle.persist(state);

		return;
	}

	clearTimeout(handle.flushTimer);
	handle.flushTimer = undefined;

	if (!settling) {
		try {
			await writeCard(handle, port, undefined);
			handle.failedWrites = 0;
		} catch (error) {
			const retryAfter = error instanceof WebAPIRateLimitedError ? error.retryAfter : undefined;
			handle.failedWrites++;

			if (handle.failedWrites > MAX_FLUSH_RETRIES) {
				handle.nextWriteAt = Date.now() + retryDelayMs(retryAfter, 1);

				return;
			}

			handle.nextWriteAt = Date.now() + retryDelayMs(retryAfter, handle.failedWrites);
			scheduleFlush(handle);
		}

		return;
	}

	try {
		for (let attempt = 1; ; attempt++) {
			try {
				await writeCard(handle, port, notify);
				break;
			} catch (error) {
				if (attempt >= SETTLE_ATTEMPTS) throw error;
				const retryAfter = error instanceof WebAPIRateLimitedError ? error.retryAfter : undefined;
				const waitMs = Math.min(retryDelayMs(retryAfter, attempt), MAX_SETTLE_WAIT_MS);
				await new Promise((resolve) => setTimeout(resolve, waitMs));
			}
		}
	} finally {
		// Landed or given up, the next submission's card posts without waiting
		// out this one's interval or failures.
		handle.failedWrites = 0;
		handle.nextWriteAt = 0;
	}
}

// One attempt at the card write, then the settle ping. Events and flushes run
// one at a time on the chain, so nothing else changes the card meanwhile.
async function writeCard(
	handle: CardHandle,
	port: SlackCardPort,
	notify: string | undefined,
): Promise<void> {
	const state = handle.state;

	if (!state) return;
	handle.dirty = false;
	let written = state;

	try {
		const rendered = renderRunCard(state, handle.lastEventAt);

		if (state.messageTs) {
			await port.update({
				channel: handle.channelId,
				ts: state.messageTs,
				text: rendered.text,
				blocks: rendered.blocks,
			});
		} else {
			const posted = await port.post({
				channel: handle.channelId,
				threadTs: handle.threadTs,
				text: rendered.text,
				blocks: rendered.blocks,
			});

			written = { ...written, messageTs: posted.ts };
			handle.state = written;
		}

		if (notify && !written.notifyPosted) {
			await port.notify({
				channel: handle.channelId,
				threadTs: handle.threadTs,
				text: notify,
			});
			written = { ...written, notifyPosted: true };
			handle.state = written;
		}
	} catch (error) {
		handle.dirty = true;
		throw error;
	} finally {
		// The interval starts when Slack answers: events queued behind a slow
		// write then collapse into the next write instead of each starting one.
		handle.nextWriteAt = Date.now() + CARD_WRITE_INTERVAL_MS;
		handle.persist(written);
	}
}

// A rate limit says how long to wait; any other failure backs off.
function retryDelayMs(retryAfter: number | undefined, failures: number): number {
	if (retryAfter !== undefined) return retryAfter * 1000;

	return CARD_WRITE_INTERVAL_MS * 2 ** (failures - 1);
}

function scheduleFlush(handle: CardHandle): void {
	if (handle.flushTimer) return;

	// A flush has no caller to report to; a failed write already reschedules.
	const flush = () => syncCard(handle, undefined).catch(() => {});

	handle.flushTimer = setTimeout(
		() => {
			handle.flushTimer = undefined;
			handle.chain = handle.chain.then(flush, flush);
		},
		Math.max(0, handle.nextWriteAt - Date.now()),
	);
}

export function applyCardEvent(
	state: RunCardState | null,
	event: CardEvent,
	now: number,
): CardApply | undefined {
	switch (event.type) {
		case 'submission_queued':
			return beginOrRefresh(state, event.submissionId, 'queued', 'Queued', now);
		case 'submission_running':
			return beginOrRefresh(state, event.submissionId, 'working', 'Working', now);
		case 'hydration': {
			const step =
				event.phase === 'start'
					? 'Hydrating workspace'
					: event.skipped
						? 'Workspace ready'
						: 'Workspace hydrated';

			const status: CardStatus = event.phase === 'start' ? 'hydrating' : 'working';

			if (state === null) {
				return {
					state: {
						submissionId: 'active',
						messageTs: null,
						status,
						step,
						startedAt: now,
					},
				};
			}

			if (isTerminal(state.status)) return undefined;

			return { state: { ...state, status, step } };
		}

		case 'tool_start': {
			const active = stateForToolEvent(state, event.submissionId, now);

			if (active === undefined) return undefined;

			return {
				state: {
					...active,
					status: 'working',
					step: stepForTool(event.toolName),
				},
			};
		}

		case 'tool': {
			const active = stateForToolEvent(state, event.submissionId, now);

			if (active === undefined) return undefined;
			const links = linksFromTool(event.toolName, event.result);

			return {
				state: {
					...active,
					branchUrl: links.branchUrl ?? active.branchUrl,
					prUrl: links.prUrl ?? active.prUrl,
				},
			};
		}

		case 'submission_settled': {
			const same =
				state !== null &&
				(state.submissionId === event.submissionId || state.submissionId === 'active');

			const base = same
				? state
				: {
						submissionId: event.submissionId,
						messageTs: null,
						status: 'working' as const,
						step: 'Working',
						startedAt: now,
					};

			const next = settle(
				{ ...base, submissionId: event.submissionId },
				event.outcome,
				event.error,
			);

			return { state: next.state, notify: next.notify };
		}

		default: {
			const _exhaustive: never = event;

			return _exhaustive;
		}
	}
}

function isSubmissionBoundary(event: RoutedCardEvent): event is SubmissionBoundaryEvent {
	return event.type === 'submission_queued' || event.type === 'submission_running';
}

const MODEL_HINT = 'new threads can pick `$model:&lt;name&gt; $effort:&lt;level&gt;`';

export type CardRender = {
	text: string;
	blocks: SlackBlock[];
};

export function renderRunCard(state: RunCardState, now: number): CardRender {
	const statusLabel = statusText(state.status);
	const elapsed = formatElapsed(now - state.startedAt);
	const route = formatModelRoute(state);

	const text = route
		? `${statusLabel} · ${state.step} · ${elapsed} · ${route}`
		: `${statusLabel} · ${state.step} · ${elapsed}`;

	const links: string[] = [];

	if (state.branchUrl) links.push(`<${state.branchUrl}|branch>`);

	if (state.prUrl) links.push(`<${state.prUrl}|pull request>`);

	const contextBits: string[] = [];

	if (route) contextBits.push(escapeMrkdwn(route));

	if (state.modelIsDefault) contextBits.push(MODEL_HINT);

	if (links.length > 0) contextBits.push(links.join('  ·  '));

	return {
		text,
		blocks: blockList(
			section(
				`${statusEmoji(state.status)} *${statusLabel}*  ·  ${escapeMrkdwn(state.step)}  ·  \`${elapsed}\``,
			),
			contextBits.length > 0 && context(contextBits.join('  ·  ')),
		),
	};
}

function withModelRoute(state: RunCardState, handle: CardHandle): RunCardState {
	if (handle.model === undefined && handle.thinkingLevel === undefined) return state;

	return {
		...state,
		model: handle.model ?? state.model,
		thinkingLevel: handle.thinkingLevel ?? state.thinkingLevel,
		modelIsDefault: handle.model ? handle.modelIsDefault : state.modelIsDefault,
	};
}

export function formatModelRoute(
	state: Pick<RunCardState, 'model' | 'thinkingLevel'>,
): string | undefined {
	if (state.model === undefined) return undefined;

	if (state.thinkingLevel === undefined) return state.model;

	return `${state.model} · thinking ${state.thinkingLevel}`;
}

export function formatElapsed(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));

	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	const rest = seconds % 60;

	return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`;
}

function beginOrRefresh(
	state: RunCardState | null,
	submissionId: string,
	status: CardStatus,
	step: string,
	now: number,
): CardApply {
	if (state !== null && state.submissionId === submissionId) {
		if (isTerminal(state.status) || statusRank(status) < statusRank(state.status)) {
			return { state };
		}

		return { state: { ...state, status, step } };
	}

	if (state !== null && state.submissionId === 'active' && !isTerminal(state.status)) {
		const nextStatus = statusRank(status) < statusRank(state.status) ? state.status : status;
		const nextStep = statusRank(status) < statusRank(state.status) ? state.step : step;

		return { state: { ...state, submissionId, status: nextStatus, step: nextStep } };
	}

	return {
		state: {
			submissionId,
			messageTs: null,
			status,
			step,
			startedAt: now,
		},
	};
}

function stateForToolEvent(
	state: RunCardState | null,
	submissionId: string,
	now: number,
): RunCardState | undefined {
	if (state !== null && state.submissionId === submissionId) {
		return isTerminal(state.status) ? undefined : state;
	}

	if (state !== null && state.submissionId === 'active' && !isTerminal(state.status)) {
		return { ...state, submissionId };
	}

	return {
		submissionId,
		messageTs: null,
		status: 'working',
		step: 'Working',
		startedAt: now,
	};
}

function statusRank(status: CardStatus): number {
	switch (status) {
		case 'queued':
			return 0;
		case 'hydrating':
			return 1;
		case 'working':
			return 2;
		case 'completed':
		case 'failed':
		case 'aborted':
			return 3;
		default: {
			const _exhaustive: never = status;

			return _exhaustive;
		}
	}
}

function settle(
	state: RunCardState,
	outcome: 'completed' | 'failed' | 'aborted',
	error: string | undefined,
): CardApply {
	if (outcome === 'completed') {
		const step = state.prUrl ? 'Pull request opened' : 'Completed';
		const notify = state.prUrl ? `Done: ${state.prUrl}` : undefined;

		return { state: { ...state, status: 'completed', step }, notify };
	}

	if (outcome === 'aborted') {
		return { state: { ...state, status: 'aborted', step: 'Aborted' }, notify: 'Aborted.' };
	}

	if (!error) {
		return {
			state: { ...state, status: 'failed', step: 'Failed: see thread' },
			notify: 'Failed: see thread',
		};
	}

	// The card's status line stays short; the thread message carries the
	// whole error so links and provider messages survive.
	return {
		state: { ...state, status: 'failed', step: `Failed: ${clip(error, 200)}` },
		notify: `Failed: ${escapeMrkdwn(clip(error, FAILURE_NOTIFY_MAX_CHARS))}`,
	};
}

function stepForTool(toolName: string): string {
	for (const [name, step] of Object.entries(STEP_BY_TOOL)) {
		if (name === toolName) return step;
	}

	return `Running ${toolName}`;
}

type ToolLinks = {
	branchUrl?: string;
	prUrl?: string;
};

function linksFromTool(toolName: string, result: JsonValue | undefined): ToolLinks {
	if (result === undefined) return {};
	const url = findHtmlUrl(result);

	if (url === undefined) return {};

	if (toolName === 'open_pull_request') return { prUrl: url };

	if (toolName === 'checkpoint_working_branch' || toolName === 'create_working_branch') {
		return { branchUrl: url };
	}

	return {};
}

const githubHttpsUrlSchema = v.pipe(v.string(), v.startsWith('https://github.com/'));

function findHtmlUrl(value: JsonValue): string | undefined {
	if (v.is(githubHttpsUrlSchema, value)) return value;

	if (!v.is(jsonObjectSchema, value)) return undefined;

	const htmlUrl = value.htmlUrl;

	if (v.is(githubHttpsUrlSchema, htmlUrl)) return htmlUrl;

	const nested = [value.output, value.details, value.result];

	for (const candidate of nested) {
		if (candidate !== undefined && v.is(jsonValueSchema, candidate)) {
			const found = findHtmlUrl(candidate);

			if (found !== undefined) return found;
		}
	}

	return undefined;
}

function cardChanged(prev: RunCardState | null, next: RunCardState): boolean {
	if (prev === null) return true;

	return (
		prev.submissionId !== next.submissionId ||
		prev.status !== next.status ||
		prev.step !== next.step ||
		prev.branchUrl !== next.branchUrl ||
		prev.prUrl !== next.prUrl ||
		prev.model !== next.model ||
		prev.thinkingLevel !== next.thinkingLevel ||
		prev.modelIsDefault !== next.modelIsDefault
	);
}

function isTerminal(status: CardStatus): boolean {
	return status === 'completed' || status === 'failed' || status === 'aborted';
}

function statusText(status: CardStatus): string {
	switch (status) {
		case 'queued':
			return 'Queued';
		case 'hydrating':
			return 'Hydrating';
		case 'working':
			return 'Working';
		case 'completed':
			return 'Completed';
		case 'failed':
			return 'Failed';
		case 'aborted':
			return 'Aborted';
		default: {
			const _exhaustive: never = status;

			return _exhaustive;
		}
	}
}

function statusEmoji(status: CardStatus): string {
	switch (status) {
		case 'queued':
			return ':hourglass:';
		case 'hydrating':
		case 'working':
			return ':gear:';
		case 'completed':
			return ':white_check_mark:';
		case 'failed':
			return ':x:';
		case 'aborted':
			return ':stop_sign:';
		default: {
			const _exhaustive: never = status;

			return _exhaustive;
		}
	}
}

// The card has its own client: a rate-limited card write must not pause the
// shared client the reply tool posts through. Rate-limited calls reject so
// the card can drop the write; a hung socket times out instead of stalling
// the card chain. syncCard owns retries, so the client makes one attempt.
let cardClient: { token: string; client: SlackBotClient } | undefined;

function getCardClient(token: string): SlackBotClient {
	if (cardClient?.token !== token) {
		const client = new WebClient(token, {
			fetch: slackFetch,
			rejectRateLimitedCalls: true,
			retryConfig: { retries: 0 },
			timeout: 10_000,
		});

		cardClient = { token, client };
	}

	return cardClient.client;
}

function slackCardPort(token: string): SlackCardPort {
	const client = getCardClient(token);

	return {
		async post({ channel, threadTs, text, blocks }) {
			const result = await client.chat.postMessage({
				channel,
				thread_ts: threadTs,
				text,
				blocks,
			});

			return { ts: result.ts ?? null };
		},
		async update({ channel, ts, text, blocks }) {
			await client.chat.update({
				channel,
				ts,
				text,
				blocks,
			});
		},
		async notify({ channel, threadTs, text }) {
			await client.chat.postMessage({
				channel,
				thread_ts: threadTs,
				text,
			});
		},
	};
}
