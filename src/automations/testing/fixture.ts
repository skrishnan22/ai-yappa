import type { AutomationFields, NewAutomation } from '../automation.ts';

export const DEFAULT_AUTOMATION_FIELDS: AutomationFields = {
	kind: 'agent',
	title: 'Merged PRs',
	prompt: "Post yesterday's merged PRs.",
	scope: 'channel',
	destinationChannelId: 'C_ENG',
	repo: 'https://github.com/acme/api.git',
	schedule: { kind: 'recurring', cron: '0 9 * * 1-5' },
	timezone: 'Asia/Kolkata',
};

export function newAutomation(overrides: Partial<NewAutomation> = {}): NewAutomation {
	return {
		...DEFAULT_AUTOMATION_FIELDS,
		id: 'a1',
		ownerUserId: 'U_OWNER',
		nextRunAt: '2026-10-14T03:30:00.000Z',
		createdAt: '2026-10-14T03:00:00.000Z',
		...overrides,
	};
}
