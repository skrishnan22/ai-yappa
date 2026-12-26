import { afterEach, describe, expect, test, vi } from 'vitest';
import type { JsonValue } from '../json.ts';
import {
	__resetRunCardForTests,
	applyCardEvent,
	bindRunCard,
	formatElapsed,
	publishCardEvent,
	renderRunCard,
	type CardEvent,
	type RoutedCardEvent,
	type RunCardState,
} from './run-card.ts';
import { stringParam, stubSlackApi } from './testing/slack-api-stub.ts';
import { __resetSlackClientForTests, getSlackClient } from './slack-reply.ts';

type SlackCardPort = {
	post(args: {
		channel: string;
		threadTs: string;
		text: string;
		blocks: JsonValue;
	}): Promise<{ ts: string | null }>;
	update(args: { channel: string; ts: string; text: string; blocks: JsonValue }): Promise<void>;
	notify(args: { channel: string; threadTs: string; text: string }): Promise<void>;
};

const TOKEN = 'xoxb-test';

// Routes the Slack Web API calls the card makes to the fake: chat.postMessage
// with blocks is the card post, without blocks the settle ping, and
// chat.update edits the card. A throwing notify surfaces as a Slack API error.
function stubCardApi(port: SlackCardPort) {
	return stubSlackApi(async (call): Promise<Record<string, JsonValue>> => {
		const { method, params } = call;

		if (method === 'chat.update') {
			await port.update({
				channel: stringParam(call, 'channel'),
				ts: stringParam(call, 'ts'),
				text: stringParam(call, 'text'),
				blocks: params.blocks ?? null,
			});

			return { ok: true };
		}

		if (params.blocks) {
			const posted = await port.post({
				channel: stringParam(call, 'channel'),
				threadTs: stringParam(call, 'thread_ts'),
				text: stringParam(call, 'text'),
				blocks: params.blocks,
			});

			return { ok: true, ts: posted.ts };
		}

		try {
			await port.notify({
				channel: stringParam(call, 'channel'),
				threadTs: stringParam(call, 'thread_ts'),
				text: stringParam(call, 'text'),
			});
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		}

		return { ok: true };
	});
}

afterEach(() => {
	vi.useRealTimers();
	__resetRunCardForTests();
	__resetSlackClientForTests();
	vi.unstubAllGlobals();
});

function working(overrides?: Partial<RunCardState>): RunCardState {
	return {
		submissionId: 'sub-1',
		messageTs: '9.9',
		status: 'working',
		step: 'Working',
		startedAt: 1_000,
		...overrides,
	};
}

function routed(event: CardEvent, instanceId = 'conversation-1'): RoutedCardEvent {
	return { ...event, instanceId };
}

describe('applyCardEvent', () => {
	test('opens a new card on submission_running', () => {
		expect(
			applyCardEvent(null, { type: 'submission_running', submissionId: 'sub-1' }, 5_000),
		).toEqual({
			state: {
				submissionId: 'sub-1',
				messageTs: null,
				status: 'working',
				step: 'Working',
				startedAt: 5_000,
			},
		});
	});

	test('keeps messageTs when the same submission is re-emitted', () => {
		const applied = applyCardEvent(
			working(),
			{ type: 'submission_running', submissionId: 'sub-1' },
			8_000,
		);

		expect(applied?.state.messageTs).toBe('9.9');
		expect(applied?.state.startedAt).toBe(1_000);
	});

	test('posts a new card for a later submission', () => {
		const applied = applyCardEvent(
			working({ status: 'completed', step: 'Completed' }),
			{ type: 'submission_running', submissionId: 'sub-2' },
			9_000,
		);

		expect(applied?.state).toEqual({
			submissionId: 'sub-2',
			messageTs: null,
			status: 'working',
			step: 'Working',
			startedAt: 9_000,
		});
	});

	test('does not post a second card when hydration used a placeholder id', () => {
		const hydrated = applyCardEvent(null, { type: 'hydration', phase: 'start' }, 1_000);
		expect(hydrated?.state.submissionId).toBe('active');

		const running = applyCardEvent(
			hydrated!.state,
			{ type: 'submission_running', submissionId: 'sub-1' },
			2_000,
		);

		expect(running?.state.submissionId).toBe('sub-1');
		expect(running?.state.status).toBe('working');
		expect(running?.state.messageTs).toBeNull();
	});

	test('a tool event from a later submission does not keep the old messageTs', () => {
		const applied = applyCardEvent(
			working({ messageTs: 'old.ts' }),
			{ type: 'tool_start', submissionId: 'sub-2', toolName: 'bash' },
			9_000,
		);

		expect(applied?.state.submissionId).toBe('sub-2');
		expect(applied?.state.messageTs).toBeNull();
		expect(applied?.state.step).toBe('Running a command');
	});

	test('does not downgrade working back to queued on replay', () => {
		const applied = applyCardEvent(
			working(),
			{ type: 'submission_queued', submissionId: 'sub-1' },
			2_000,
		);

		expect(applied?.state.status).toBe('working');
		expect(applied?.state.step).toBe('Working');
	});

	test('hydration start then done updates the step without a new card', () => {
		const start = applyCardEvent(working(), { type: 'hydration', phase: 'start' }, 2_000);
		expect(start?.state.status).toBe('hydrating');
		expect(start?.state.step).toBe('Hydrating workspace');
		expect(start?.state.messageTs).toBe('9.9');

		const done = applyCardEvent(
			start!.state,
			{ type: 'hydration', phase: 'done', skipped: true },
			3_000,
		);

		expect(done?.state.status).toBe('working');
		expect(done?.state.step).toBe('Workspace ready');
	});

	test('tool_start maps known tools and leaves unknown names readable', () => {
		expect(
			applyCardEvent(
				working(),
				{ type: 'tool_start', submissionId: 'sub-1', toolName: 'open_pull_request' },
				2_000,
			)?.state.step,
		).toBe('Opening pull request');
		expect(
			applyCardEvent(
				working(),
				{ type: 'tool_start', submissionId: 'sub-1', toolName: 'mystery' },
				2_000,
			)?.state.step,
		).toBe('Running mystery');
	});

	test('ignores tool_start after the submission settled', () => {
		expect(
			applyCardEvent(
				working({ status: 'completed', step: 'Completed' }),
				{ type: 'tool_start', submissionId: 'sub-1', toolName: 'bash' },
				2_000,
			),
		).toBeUndefined();
	});

	test('scrapes PR and branch urls out of nested tool results', () => {
		const withBranch = applyCardEvent(
			working(),
			{
				type: 'tool',
				submissionId: 'sub-1',
				toolName: 'checkpoint_working_branch',
				result: { output: { htmlUrl: 'https://github.com/org/repo/tree/agent/x' } },
			},
			2_000,
		);

		expect(withBranch?.state.branchUrl).toBe('https://github.com/org/repo/tree/agent/x');

		const withPr = applyCardEvent(
			withBranch!.state,
			{
				type: 'tool',
				submissionId: 'sub-1',
				toolName: 'open_pull_request',
				result: { details: { output: { htmlUrl: 'https://github.com/org/repo/pull/4' } } },
			},
			2_000,
		);

		expect(withPr?.state.prUrl).toBe('https://github.com/org/repo/pull/4');
		expect(withPr?.state.branchUrl).toBe('https://github.com/org/repo/tree/agent/x');
	});

	test('settlement posts a notify ping and keeps the PR link', () => {
		const applied = applyCardEvent(
			working({ prUrl: 'https://github.com/org/repo/pull/4' }),
			{ type: 'submission_settled', submissionId: 'sub-1', outcome: 'completed' },
			4_000,
		);

		expect(applied?.state.status).toBe('completed');
		expect(applied?.state.step).toBe('Pull request opened');
		expect(applied?.notify).toBe('Done: https://github.com/org/repo/pull/4');
	});

	test('completed without a PR does not ping Done', () => {
		const applied = applyCardEvent(
			working(),
			{ type: 'submission_settled', submissionId: 'sub-1', outcome: 'completed' },
			4_000,
		);

		expect(applied?.state.status).toBe('completed');
		expect(applied?.notify).toBeUndefined();
	});

	test('a long failure keeps the card short but posts the whole error in the thread', () => {
		const error = `dispatch(sub-1) failed: 400: {"message":"${'x'.repeat(200)} See https://opencode.ai/docs/go/#models"}`;

		const applied = applyCardEvent(
			working(),
			{ type: 'submission_settled', submissionId: 'sub-1', outcome: 'failed', error },
			4_000,
		);

		expect(applied?.state.step.length).toBeLessThanOrEqual('Failed: '.length + 200);
		expect(applied?.notify).toBe(`Failed: ${error}`);
	});

	test('the thread message shows angle brackets in the error as text', () => {
		const applied = applyCardEvent(
			working(),
			{
				type: 'submission_settled',
				submissionId: 'sub-1',
				outcome: 'failed',
				error: 'bad <!channel> & <html>',
			},
			4_000,
		);

		expect(applied?.notify).toBe('Failed: bad &lt;!channel&gt; &amp; &lt;html&gt;');
	});
});

describe('renderRunCard', () => {
	test('includes elapsed, step, and links', () => {
		const rendered = renderRunCard(
			working({
				startedAt: 0,
				prUrl: 'https://github.com/org/repo/pull/4',
				step: 'Opening pull request',
			}),
			65_000,
		);

		expect(rendered.text).toContain('Working');
		expect(rendered.text).toContain('Opening pull request');
		expect(JSON.stringify(rendered.blocks)).not.toContain('"type":"header"');
		expect(JSON.stringify(rendered.blocks)).toContain('1m 5s');
		expect(JSON.stringify(rendered.blocks)).toContain('pull request');
	});

	test('shows model and thinking level in the context block', () => {
		const rendered = renderRunCard(
			working({
				startedAt: 0,
				model: 'opencode-go/deepseek-v4-flash',
				thinkingLevel: 'medium',
			}),
			1_000,
		);

		expect(rendered.text).toContain('opencode-go/deepseek-v4-flash · thinking medium');
		expect(JSON.stringify(rendered.blocks)).toContain(
			'opencode-go/deepseek-v4-flash · thinking medium',
		);
	});

	test('hints at model: only when the thread uses the default model', () => {
		const hint = 'new threads can pick `$model:&lt;name&gt; $effort:&lt;level&gt;`';
		const route = { startedAt: 0, model: 'opencode-go/kimi-k3', thinkingLevel: 'high' };

		expect(
			JSON.stringify(renderRunCard(working({ ...route, modelIsDefault: true }), 1_000).blocks),
		).toContain(hint);
		expect(JSON.stringify(renderRunCard(working(route), 1_000).blocks)).not.toContain(hint);
	});
});

describe('formatElapsed', () => {
	test('formats seconds and minutes', () => {
		expect(formatElapsed(900)).toBe('0s');
		expect(formatElapsed(4_000)).toBe('4s');
		expect(formatElapsed(60_000)).toBe('1m');
		expect(formatElapsed(65_000)).toBe('1m 5s');
	});
});

describe('publishCardEvent', () => {
	function setupCard({
		instanceId = 'conversation-1',
		threadTs = '1.2',
		state: initialState = null,
		model,
		thinkingLevel,
		port,
	}: {
		instanceId?: string;
		threadTs?: string;
		state?: RunCardState | null;
		model?: string;
		thinkingLevel?: string;
		port?: Partial<SlackCardPort>;
	} = {}) {
		const posts: Array<{ ts: string; channel: string; threadTs: string; text: string }> = [];
		const updates: Array<{ ts: string }> = [];
		const notifies: Array<{ channel: string; threadTs: string; text: string }> = [];
		const persisted: RunCardState[] = [];

		stubCardApi({
			async post(args) {
				const ts = `card-${posts.length + 1}`;
				posts.push({ ts, channel: args.channel, threadTs: args.threadTs, text: args.text });

				return { ts };
			},
			async update(args) {
				updates.push({ ts: args.ts });
			},
			async notify(args) {
				notifies.push(args);
			},
			...port,
		});

		const bind = (state: RunCardState | null = initialState) =>
			bindRunCard({
				instanceId,
				channelId: 'C1',
				threadTs,
				state,
				model,
				thinkingLevel,
				persist(next) {
					persisted.push(next);
				},
				token: TOKEN,
			});

		bind();

		return { posts, updates, notifies, persisted, bind };
	}

	test('replays a submission boundary that arrived before the card was bound', async () => {
		vi.useFakeTimers();
		await publishCardEvent(routed({ type: 'submission_running', submissionId: 'sub-2' }), 1_000);
		const { posts, updates } = setupCard({ state: working({ messageTs: 'old.ts' }) });

		await publishCardEvent(routed({ type: 'hydration', phase: 'start' }), 2_000);
		await vi.advanceTimersByTimeAsync(2_000);

		expect(posts.map((p) => p.ts)).toEqual(['card-1']);
		expect(updates).toEqual([{ ts: 'card-1' }]);
	});

	test('posts once when hydration overlaps a new submission', async () => {
		vi.useFakeTimers();
		let releasePost = () => {};

		const postGate = new Promise<void>((resolve) => {
			releasePost = resolve;
		});

		const posts: string[] = [];

		const { updates } = setupCard({
			state: working({ status: 'completed', step: 'Completed', messageTs: 'old.ts' }),
			port: {
				async post() {
					const ts = `card-${posts.length + 1}`;
					posts.push(ts);
					await postGate;

					return { ts };
				},
			},
		});

		const running = publishCardEvent(
			routed({ type: 'submission_running', submissionId: 'sub-2' }),
			1_000,
		);

		const hydration = publishCardEvent(routed({ type: 'hydration', phase: 'start' }), 1_000);

		releasePost();
		await Promise.all([running, hydration]);
		await vi.advanceTimersByTimeAsync(2_000);

		expect(posts).toEqual(['card-1']);
		expect(updates).toEqual([{ ts: 'card-1' }]);
	});

	test('stamps model route from bindRunCard onto the posted card', async () => {
		const { posts, persisted } = setupCard({
			model: 'opencode-go/deepseek-v4-flash',
			thinkingLevel: 'medium',
		});

		await publishCardEvent(routed({ type: 'submission_running', submissionId: 'sub-1' }), 1_000);
		expect(posts[0]?.text).toContain('opencode-go/deepseek-v4-flash · thinking medium');
		expect(persisted.at(-1)?.model).toBe('opencode-go/deepseek-v4-flash');
		expect(persisted.at(-1)?.thinkingLevel).toBe('medium');
	});

	test('does not route a new conversation event through the previously bound thread', async () => {
		const first = setupCard({ instanceId: 'conversation-1', threadTs: 'first-thread.ts' });

		await publishCardEvent(
			routed({ type: 'submission_queued', submissionId: 'sub-2' }, 'conversation-2'),
		);
		expect(first.posts).toEqual([]);

		const second = setupCard({ instanceId: 'conversation-2', threadTs: 'second-thread.ts' });
		await publishCardEvent(
			routed({ type: 'submission_running', submissionId: 'sub-2' }, 'conversation-2'),
		);

		expect(second.posts).toEqual([
			expect.objectContaining({ channel: 'C1', threadTs: 'second-thread.ts' }),
		]);
	});

	test('posts once then updates the same message, and notifies on settle', async () => {
		const { posts, updates, notifies, persisted } = setupCard();

		await publishCardEvent(routed({ type: 'submission_running', submissionId: 'sub-1' }), 1_000);
		await publishCardEvent(
			routed({ type: 'tool_start', submissionId: 'sub-1', toolName: 'bash' }),
			2_000,
		);
		await publishCardEvent(
			routed({
				type: 'tool',
				submissionId: 'sub-1',
				toolName: 'open_pull_request',
				result: { output: { htmlUrl: 'https://github.com/org/repo/pull/4' } },
			}),
			3_000,
		);
		await publishCardEvent(
			routed({ type: 'submission_settled', submissionId: 'sub-1', outcome: 'completed' }),
			4_000,
		);

		expect(posts).toHaveLength(1);
		expect(updates.length).toBeGreaterThan(0);
		expect(notifies).toEqual([
			{ channel: 'C1', threadTs: '1.2', text: 'Done: https://github.com/org/repo/pull/4' },
		]);
		expect(persisted.at(-1)?.messageTs).toBe('card-1');
		expect(persisted.at(-1)?.notifyPosted).toBe(true);
	});

	test('a new submission posts a new Slack message', async () => {
		vi.useFakeTimers();
		const { posts, updates, persisted, bind } = setupCard();

		await publishCardEvent(routed({ type: 'submission_running', submissionId: 'sub-1' }), 1_000);
		await publishCardEvent(
			routed({ type: 'submission_settled', submissionId: 'sub-1', outcome: 'completed' }),
			2_000,
		);
		expect(posts.map((entry) => entry.ts)).toEqual(['card-1']);

		bind(persisted.at(-1) ?? null);
		updates.length = 0;
		await publishCardEvent(routed({ type: 'submission_running', submissionId: 'sub-2' }), 3_000);
		await publishCardEvent(
			routed({ type: 'tool_start', submissionId: 'sub-2', toolName: 'bash' }),
			4_000,
		);
		await vi.advanceTimersByTimeAsync(2_000);

		expect(posts.map((entry) => entry.ts)).toEqual(['card-1', 'card-2']);
		expect(persisted.at(-1)?.submissionId).toBe('sub-2');
		expect(persisted.at(-1)?.messageTs).toBe('card-2');
		expect(updates).toEqual([{ ts: 'card-2' }]);
	});

	test('persists settlement when the terminal ping fails, then retries it', async () => {
		vi.useFakeTimers();
		let notifies = 0;

		const { persisted } = setupCard({
			port: {
				async notify() {
					notifies++;

					if (notifies === 1) throw new Error('slack down');
				},
			},
		});

		await publishCardEvent(routed({ type: 'submission_running', submissionId: 'sub-1' }), 1_000);
		await publishCardEvent(
			routed({
				type: 'tool',
				submissionId: 'sub-1',
				toolName: 'open_pull_request',
				result: { output: { htmlUrl: 'https://github.com/org/repo/pull/4' } },
			}),
			2_000,
		);

		const settled = publishCardEvent(
			routed({ type: 'submission_settled', submissionId: 'sub-1', outcome: 'completed' }),
			3_000,
		);

		await vi.advanceTimersByTimeAsync(2_000);
		await settled;

		expect(notifies).toBe(2);
		expect(persisted.at(-1)?.status).toBe('completed');
		expect(persisted.at(-1)?.notifyPosted).toBe(true);
	});

	test('persists the settled card even if every terminal ping attempt fails', async () => {
		vi.useFakeTimers();

		const { persisted } = setupCard({
			port: {
				async notify() {
					throw new Error('slack down');
				},
			},
		});

		await publishCardEvent(routed({ type: 'submission_running', submissionId: 'sub-1' }), 1_000);

		const settled = publishCardEvent(
			routed({
				type: 'submission_settled',
				submissionId: 'sub-1',
				outcome: 'failed',
				error: 'boom',
			}),
			2_000,
		);

		settled.catch(() => {});
		await vi.advanceTimersByTimeAsync(14_000);
		await expect(settled).rejects.toThrow('slack down');
		expect(vi.getTimerCount()).toBe(0);

		expect(persisted.at(-1)?.status).toBe('failed');
		expect(persisted.at(-1)?.notifyPosted).not.toBe(true);
	});

	test('skips Slack when no token is bound', async () => {
		const calls = stubSlackApi();

		const persisted: RunCardState[] = [];
		bindRunCard({
			instanceId: 'conversation-1',
			channelId: 'C1',
			threadTs: '1.2',
			state: null,
			persist: (state) => {
				persisted.push(state);
			},
		});
		await publishCardEvent(routed({ type: 'submission_running', submissionId: 'sub-1' }), 1_000);
		expect(persisted[0]?.status).toBe('working');
		expect(persisted[0]?.messageTs).toBeNull();
		expect(calls).toEqual([]);
	});
});

describe('card write coalescing', () => {
	type Write = { method: string; text: string; at: number };

	// Records each card write; `respond` may return a non-200 response, or
	// hold the write open, before the default success.
	function stubWrites(respond?: (write: Write) => Promise<Response | undefined>) {
		const writes: Write[] = [];

		vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
			const body = await new Response(init?.body).text();
			const params = new URLSearchParams(body);

			const write = {
				method: new URL(String(input)).pathname.replace('/api/', ''),
				text: params.get('text') ?? '',
				at: Date.now(),
			};

			writes.push(write);

			return (await respond?.(write)) ?? Response.json({ ok: true, ts: 'card-1' });
		});

		return writes;
	}

	const updates = (writes: Write[]) => writes.filter((write) => write.method === 'chat.update');

	function bind() {
		bindRunCard({
			instanceId: 'conversation-1',
			channelId: 'C1',
			threadTs: '1.2',
			state: null,
			persist: () => {},
			token: TOKEN,
		});
	}

	const toolStart = (toolName: string) =>
		publishCardEvent(routed({ type: 'tool_start', submissionId: 'sub-1', toolName }));

	const settle = () =>
		publishCardEvent(
			routed({ type: 'submission_settled', submissionId: 'sub-1', outcome: 'completed' }),
		);

	test('collapses steps inside the interval into one write of the latest step', async () => {
		vi.useFakeTimers();
		const writes = stubWrites();
		bind();

		await publishCardEvent(routed({ type: 'submission_running', submissionId: 'sub-1' }));
		await toolStart('bash');
		await toolStart('read');
		await toolStart('grep');
		expect(updates(writes)).toEqual([]);

		await vi.advanceTimersByTimeAsync(2_000);
		expect(updates(writes).map((write) => write.text.split(' · ')[1])).toEqual([
			'Searching the workspace',
		]);

		await vi.advanceTimersByTimeAsync(10_000);
		expect(updates(writes)).toHaveLength(1);
	});

	test('writes the settled card at once, inside the interval', async () => {
		vi.useFakeTimers();
		const writes = stubWrites();
		bind();

		await publishCardEvent(routed({ type: 'submission_running', submissionId: 'sub-1' }));
		await toolStart('bash');
		await settle();

		expect(updates(writes).map((write) => write.text.split(' · ')[0])).toEqual(['Completed']);
		expect(vi.getTimerCount()).toBe(0);

		await vi.advanceTimersByTimeAsync(10_000);
		expect(updates(writes)).toHaveLength(1);
	});

	test('a step after a quiet interval writes at once, so slow turns keep their cadence', async () => {
		vi.useFakeTimers();
		const writes = stubWrites();
		bind();

		await publishCardEvent(routed({ type: 'submission_running', submissionId: 'sub-1' }));

		for (const toolName of ['bash', 'read', 'grep']) {
			await vi.advanceTimersByTimeAsync(3_000);
			const before = updates(writes).length;
			await toolStart(toolName);
			expect(updates(writes)).toHaveLength(before + 1);
		}
	});

	test('a write lost to a dropped connection is retried without a new event', async () => {
		vi.useFakeTimers();
		let drops = 2;

		const writes = stubWrites(async (write) => {
			if (write.method === 'chat.update' && drops > 0) {
				drops--;
				throw new TypeError('Network connection lost.');
			}

			return undefined;
		});

		bind();
		await publishCardEvent(routed({ type: 'submission_running', submissionId: 'sub-1' }));
		await vi.advanceTimersByTimeAsync(2_000);
		const started = toolStart('bash');
		await vi.advanceTimersByTimeAsync(7_000);
		await started;

		// Failed at once, failed again 2 s later, landed 4 s after that.
		expect(updates(writes)).toHaveLength(3);
		expect(updates(writes).at(-1)?.text).toContain('Running a command');
		expect(vi.getTimerCount()).toBe(0);
	});

	test('stops retrying a lost write while Slack stays down, without a settlement', async () => {
		vi.useFakeTimers();

		const writes = stubWrites(async (write) => {
			if (write.method === 'chat.update') throw new TypeError('Network connection lost.');

			return undefined;
		});

		bind();
		await publishCardEvent(routed({ type: 'submission_running', submissionId: 'sub-1' }));
		await vi.advanceTimersByTimeAsync(2_000);
		const started = toolStart('bash');
		await vi.advanceTimersByTimeAsync(600_000);
		await started;

		// The first write and five flushes.
		expect(updates(writes)).toHaveLength(6);
		expect(vi.getTimerCount()).toBe(0);
	});

	test('after retries give up, the next event writes on the normal interval', async () => {
		vi.useFakeTimers();
		let down = true;

		const writes = stubWrites(async (write) => {
			if (write.method === 'chat.update' && down) throw new TypeError('Network connection lost.');

			return undefined;
		});

		bind();
		await publishCardEvent(routed({ type: 'submission_running', submissionId: 'sub-1' }));
		await vi.advanceTimersByTimeAsync(2_000);
		void toolStart('bash');

		// Advance until the flush retries have given up and left no timer.
		for (
			let second = 0;
			second < 300 && (updates(writes).length === 0 || vi.getTimerCount() > 0);
			second++
		) {
			await vi.advanceTimersByTimeAsync(1_000);
		}

		down = false;
		await vi.advanceTimersByTimeAsync(3_000);
		const before = updates(writes).length;
		void toolStart('read');
		await vi.advanceTimersByTimeAsync(2_000);

		expect(updates(writes)).toHaveLength(before + 1);
		expect(updates(writes).at(-1)?.text).toContain('Reading a file');
	});

	test('a settlement that gives up does not hold back the next submission', async () => {
		vi.useFakeTimers();

		const writes = stubWrites(async (write) => {
			if (write.method === 'chat.update') throw new TypeError('Network connection lost.');

			return undefined;
		});

		bind();
		await publishCardEvent(routed({ type: 'submission_running', submissionId: 'sub-1' }));
		const outcome = { gaveUp: false };
		const settled = settle();

		settled.catch(() => {
			outcome.gaveUp = true;
		});

		// Stop the clock the moment the settlement gives up.
		for (let tick = 0; tick < 600 && !outcome.gaveUp; tick++) {
			await vi.advanceTimersByTimeAsync(100);
		}

		await expect(settled).rejects.toThrow('Network connection lost');

		const posts = () => writes.filter((write) => write.method === 'chat.postMessage');

		expect(posts()).toHaveLength(1);
		await publishCardEvent(routed({ type: 'submission_running', submissionId: 'sub-2' }));
		expect(posts()).toHaveLength(2);
	});

	test('the settled card lands through a dropped connection and leaves no timer', async () => {
		vi.useFakeTimers();
		let drops = 3;

		const writes = stubWrites(async (write) => {
			if (write.method === 'chat.update' && drops > 0) {
				drops--;
				throw new TypeError('Network connection lost.');
			}

			return undefined;
		});

		bind();
		await publishCardEvent(routed({ type: 'submission_running', submissionId: 'sub-1' }));
		await toolStart('bash');
		let settledAt = 0;

		void settle().then(() => {
			settledAt = Date.now();

			return undefined;
		});
		// Three attempts fail; the fourth lands after waits of 2, 4, and 8 s.
		await vi.advanceTimersByTimeAsync(15_000);

		expect(settledAt).toBeGreaterThan(0);
		expect(updates(writes).at(-1)?.text).toMatch(/^Completed/);
		expect(vi.getTimerCount()).toBe(0);
	});

	test('events queued behind a slow write collapse instead of each writing', async () => {
		vi.useFakeTimers();

		const writes = stubWrites(async (write) => {
			if (write.method === 'chat.update')
				await new Promise((resolve) => setTimeout(resolve, 3_000));

			return undefined;
		});

		bind();
		await publishCardEvent(routed({ type: 'submission_running', submissionId: 'sub-1' }));
		await vi.advanceTimersByTimeAsync(2_000);
		const names = ['bash', 'read', 'grep', 'edit'];

		for (let index = 0; index < 20; index++) {
			void toolStart(names[index % names.length] ?? 'bash');
			await vi.advanceTimersByTimeAsync(300);
		}

		const settledFrom = Date.now();
		const outcome = { settledAt: 0 };

		void settle().then(() => {
			outcome.settledAt = Date.now();

			return undefined;
		});

		for (let tick = 0; tick < 600 && !outcome.settledAt; tick++) {
			await vi.advanceTimersByTimeAsync(100);
		}

		// Behind at most the write in flight, then the settled write itself.
		expect(outcome.settledAt - settledFrom).toBeLessThanOrEqual(6_000);
		expect(updates(writes).length).toBeLessThanOrEqual(4);
		expect(updates(writes).at(-1)?.text).toMatch(/^Completed/);
	});

	test('an intermediate write in flight never lands after the settled card', async () => {
		vi.useFakeTimers();
		let release = () => {};

		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});

		const writes = stubWrites(async (write) => {
			if (write.method === 'chat.update' && write.text.startsWith('Working')) await gate;

			return undefined;
		});

		bind();
		await publishCardEvent(routed({ type: 'submission_running', submissionId: 'sub-1' }));
		await vi.advanceTimersByTimeAsync(2_000);

		const inFlight = toolStart('bash');
		const queued = toolStart('read');
		const settled = settle();

		release();
		await Promise.all([inFlight, queued, settled]);
		await vi.advanceTimersByTimeAsync(10_000);

		expect(updates(writes).map((write) => write.text.split(' · ').slice(0, 2).join(' · '))).toEqual(
			['Working · Running a command', 'Completed · Completed'],
		);
	});

	test('a settled card that is rate limited waits out retry-after, then lands', async () => {
		vi.useFakeTimers();
		let limited = true;

		const writes = stubWrites(async (write) => {
			if (write.method !== 'chat.update' || !limited) return undefined;
			limited = false;

			return new Response('', { status: 429, headers: { 'retry-after': '5' } });
		});

		bind();
		await publishCardEvent(routed({ type: 'submission_running', submissionId: 'sub-1' }));
		const settled = settle();

		await vi.advanceTimersByTimeAsync(4_900);
		expect(updates(writes)).toHaveLength(1);

		await vi.advanceTimersByTimeAsync(200);
		await settled;
		expect(updates(writes).map((write) => write.text.split(' · ')[0])).toEqual([
			'Completed',
			'Completed',
		]);
	});

	test('a rate-limited card write does not delay the thread reply', async () => {
		vi.useFakeTimers();

		const writes = stubWrites(async (write) =>
			write.method === 'chat.update'
				? new Response('', { status: 429, headers: { 'retry-after': '30' } })
				: undefined,
		);

		bind();
		await publishCardEvent(routed({ type: 'submission_running', submissionId: 'sub-1' }));
		await vi.advanceTimersByTimeAsync(2_000);
		await toolStart('bash');
		expect(updates(writes)).toHaveLength(1);

		let replied = false;

		void getSlackClient(TOKEN)
			.chat.postMessage({ channel: 'C1', thread_ts: '1.2', text: 'answer' })
			.finally(() => {
				replied = true;
			});
		await vi.advanceTimersByTimeAsync(100);

		expect(replied).toBe(true);

		// The dropped write is not retried before retry-after.
		await toolStart('read');
		await vi.advanceTimersByTimeAsync(20_000);
		expect(updates(writes)).toHaveLength(1);
	});
});
