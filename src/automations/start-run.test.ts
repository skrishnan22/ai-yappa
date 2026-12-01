import * as v from 'valibot';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { __resetSlackClientForTests, getSlackClient } from '../channels/slack-reply.ts';
import { stubSlackApi } from '../channels/testing/slack-api-stub.ts';
import type { ConversationRuntime } from '../conversations/start.ts';
import type { CodexAuthControl } from '../integrations/codex-auth/codex-auth.ts';
import type { Automation } from './automation.ts';
import { createStartRun } from './start-run.ts';
import { __resetWorkspaceTeamForTests } from './workspace.ts';

afterEach(() => {
	vi.unstubAllGlobals();
	__resetSlackClientForTests();
	__resetWorkspaceTeamForTests();
});

const automation: Automation = {
	id: 'a1',
	kind: 'agent',
	title: 'Merged PRs',
	prompt: "Post yesterday's merged PRs.",
	scope: 'channel',
	destinationChannelId: 'C_ENG',
	repo: 'https://github.com/acme/api.git',
	schedule: { kind: 'recurring', cron: '0 9 * * 1-5' },
	timezone: 'Asia/Kolkata',
	ownerUserId: 'U_OWNER',
	status: 'active',
	lastScheduledAt: '2026-10-13T03:30:00.000Z',
	consecutiveFailures: 0,
	createdAt: '2026-10-01T00:00:00.000Z',
	updatedAt: '2026-10-01T00:00:00.000Z',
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

const RECEIPT = {
	submissionId: 'sub-1',
	acceptedAt: '2026-10-14T03:30:05.000Z',
	uid: 'uid-1',
};

describe('createStartRun', () => {
	test("starts the owner's conversation in the header thread", async () => {
		stubSlackApi(async () => ({ ok: true, team_id: 'T_HOME' }));

		const requests: Array<Parameters<ConversationRuntime['dispatch']>[1]> = [];

		const runtime: ConversationRuntime = {
			dispatch: async (_agent, request) => {
				requests.push(request);

				return RECEIPT;
			},
		};

		const startRun = createStartRun({
			runtime,
			slack: getSlackClient('xoxb-test'),
			instanceId: ({ teamId, channelId, threadTs }) =>
				`slack:v1:${teamId}:${channelId}:${threadTs}`,
			codexAuth,
			now: () => new Date('2026-10-14T03:30:05.000Z'),
		});

		const started = await startRun({
			automation,
			threadTs: '100.1',
			fireTime: '2026-10-14T03:30:00.000Z',
		});

		expect(started).toEqual({
			conversationId: 'slack:v1:T_HOME:C_ENG:100.1',
			submissionId: 'sub-1',
		});
		expect(requests[0]).toMatchObject({
			id: 'slack:v1:T_HOME:C_ENG:100.1',
			idempotencyKey: 'automation:a1:2026-10-14T03:30:00.000Z',
			initialData: {
				channelId: 'C_ENG',
				threadTs: '100.1',
				startedBy: 'U_OWNER',
				repo: automation.repo,
				automationId: 'a1',
			},
			message: {
				kind: 'signal',
				type: 'automation.fire',
				attributes: {
					eventId: 'automation:a1:2026-10-14T03:30:00.000Z',
					userId: 'U_OWNER',
					automationId: 'a1',
					scheduledAt: '2026-10-14T03:30:00.000Z',
					previousScheduledAt: '2026-10-13T03:30:00.000Z',
					modelRoute: 'opencode-go',
				},
			},
		});
		expect(JSON.stringify(requests[0])).toContain("Post yesterday's merged PRs.");
	});

	test('the team id is asked for once and reused', async () => {
		const calls = stubSlackApi(async () => ({ ok: true, team_id: 'T_HOME' }));

		const runtime: ConversationRuntime = {
			dispatch: async () => RECEIPT,
		};

		const startRun = createStartRun({
			runtime,
			slack: getSlackClient('xoxb-test'),
			instanceId: ({ teamId }) => `slack:v1:${teamId}:C_ENG:100.1`,
			codexAuth,
			now: () => new Date('2026-10-14T03:30:05.000Z'),
		});

		await startRun({ automation, threadTs: '100.1', fireTime: '2026-10-14T03:30:00.000Z' });
		await startRun({ automation, threadTs: '100.2', fireTime: '2026-10-15T03:30:00.000Z' });

		expect(calls.filter((call) => call.method === 'auth.test')).toHaveLength(1);
	});

	test('a fire with no previous occurrence omits it', async () => {
		stubSlackApi(async () => ({ ok: true, team_id: 'T_HOME' }));

		const requests: Array<Parameters<ConversationRuntime['dispatch']>[1]> = [];

		const runtime: ConversationRuntime = {
			dispatch: async (_agent, request) => {
				requests.push(request);

				return RECEIPT;
			},
		};

		const startRun = createStartRun({
			runtime,
			slack: getSlackClient('xoxb-test'),
			instanceId: ({ teamId }) => `slack:v1:${teamId}:C_ENG:100.1`,
			codexAuth,
			now: () => new Date('2026-10-14T03:30:05.000Z'),
		});

		await startRun({
			automation: { ...automation, lastScheduledAt: undefined },
			threadTs: '100.1',
			fireTime: '2026-10-14T03:30:00.000Z',
		});

		const signal = v.parse(
			v.object({ kind: v.literal('signal'), attributes: v.record(v.string(), v.string()) }),
			requests[0]?.message,
		);

		expect(signal.attributes).toMatchObject({ scheduledAt: '2026-10-14T03:30:00.000Z' });
		expect(signal.attributes).not.toHaveProperty('previousScheduledAt');
	});
});
