import type { SlackThreadRef } from '@flue/slack';
import type { SlackBotClient } from '../channels/slack-reply.ts';
import {
	type ConversationRuntime,
	modelRouteForDispatch,
	startConversation,
} from '../conversations/start.ts';
import type { CodexAuthControl } from '../integrations/codex-auth/codex-auth.ts';
import type { Automation } from './automation.ts';
import type { StartRun } from './scheduler.ts';
import { workspaceTeamId } from './workspace.ts';

// The model prompt for one fire; the owner's text is quoted as-is.
export function automationSignalBody({
	automation,
	fireTime,
}: {
	automation: Automation;
	fireTime: string;
}): string {
	return [
		`Scheduled automation "${automation.title}" by <@${automation.ownerUserId}>, fire time ${fireTime}.`,
		'Do this now and post the result with reply_in_slack_thread:',
		'',
		automation.prompt,
	].join('\n');
}

// Turns a claimed fire into a fresh Coworker in the run header's thread. The
// idempotency key is the fire itself, so a retried dispatch cannot start twice.
export function createStartRun({
	runtime,
	slack,
	instanceId,
	codexAuth,
	now,
}: {
	runtime: ConversationRuntime;
	slack: SlackBotClient;
	instanceId: (thread: SlackThreadRef) => string;
	codexAuth: () => CodexAuthControl;
	now: () => Date;
}): StartRun {
	return async ({ automation, threadTs, fireTime }) => {
		const teamId = await workspaceTeamId(slack);
		const thread = { teamId, channelId: automation.destinationChannelId, threadTs };
		const id = instanceId(thread);
		const modelRoute = await modelRouteForDispatch(codexAuth);
		const key = `automation:${automation.id}:${fireTime}`;

		const attributes = {
			eventId: key,
			userId: automation.ownerUserId,
			automationId: automation.id,
			scheduledAt: fireTime,
			modelRoute,
		};

		// Only a fire with an earlier occurrence can report the gap.
		const fireAttributes = automation.lastScheduledAt
			? { ...attributes, previousScheduledAt: automation.lastScheduledAt }
			: attributes;

		const receipt = await startConversation({
			runtime,
			now: now(),
			start: {
				id,
				thread,
				startedBy: automation.ownerUserId,
				repo: automation.repo,
				automationId: automation.id,
				idempotencyKey: key,
				message: {
					type: 'automation.fire',
					body: automationSignalBody({ automation, fireTime }),
					attributes: fireAttributes,
				},
			},
		});

		return { conversationId: id, submissionId: receipt.submissionId };
	};
}
