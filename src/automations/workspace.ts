import type { SlackBotClient } from '../channels/slack-reply.ts';

// One deployment serves one workspace (ADR 0001); ask Slack once per isolate.
let cached: Promise<string> | undefined;

async function askTeamId(slack: SlackBotClient): Promise<string> {
	const { team_id: teamId } = await slack.auth.test();

	if (!teamId) throw new Error('Slack auth.test returned no team id.');

	return teamId;
}

export function workspaceTeamId(slack: SlackBotClient): Promise<string> {
	// A failed lookup must not cache its rejection for the isolate's lifetime.
	cached ??= askTeamId(slack).catch((error: Error) => {
		cached = undefined;

		throw error;
	});

	return cached;
}

/** Test-only. */
export function __resetWorkspaceTeamForTests(): void {
	cached = undefined;
}
