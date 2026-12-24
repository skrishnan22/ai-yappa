export type ChannelConfig = {
	defaultRepo: string;
};

// Slack users who may run `/aiyappa openai connect` and `disconnect`, which
// bind the whole deployment to one ChatGPT subscription (ADR 0020). Any
// workspace member may use Yappa in any channel or DM (ADR 0024); empty means
// nobody may connect.
export const codexAdminIds = new Set<string>(['U0BGR738WMC', 'U07DF242XU6']);

// Slack users whose requests may use integrations that read data from every
// conversation, such as Langfuse traces (ADR 0027). Empty means nobody.
export const operatorIds: ReadonlySet<string> = codexAdminIds;

// Models a user may pick with `$model:<alias>` when starting a thread
// (docs/superpowers/specs/2026-09-27-per-conversation-model-choice-design.md).
// Keep aliases more than two edits apart: typo correction depends on it.
export const modelAliases = {
	sol: { provider: 'chatgpt', modelId: 'gpt-6.1-sol' },
	luna: { provider: 'chatgpt', modelId: 'gpt-6-luna' },
	deepseek: { provider: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
	kimi: { provider: 'opencode-go', modelId: 'kimi-k3' },
	glm: { provider: 'opencode-go', modelId: 'glm-5.3' },
} as const satisfies Record<string, { provider: 'chatgpt' | 'opencode-go'; modelId: string }>;

export const channelRepos = {
	// C0123ABCD: { defaultRepo: 'https://github.com/org/pilot' },
	C0BTJCJD69K: { defaultRepo: 'https://github.com/skrishnan22/codevil.git' },
	C0C172RQLSD: { defaultRepo: 'https://github.com/skrishnan22/codevil.git' },
	C0C4QH6RVNJ: { defaultRepo: 'https://github.com/skrishnan22/ai-yappa.git' },
};

export function isCodexAdmin(userId: string | undefined): boolean {
	if (!userId) return false;

	return codexAdminIds.has(userId);
}

export function isOperator(userId: string | undefined): boolean {
	if (!userId) return false;

	return operatorIds.has(userId);
}

export function repoForChannel(channelId: string): string | undefined {
	switch (channelId) {
		case 'C0BTJCJD69K':
		case 'C0C172RQLSD':
		case 'C0C4QH6RVNJ':
			return channelRepos[channelId].defaultRepo;
		default:
			return undefined;
	}
}
