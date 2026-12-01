import { describe, expect, test } from 'vitest';
import type { Api, Model } from '@earendil-works/pi-ai';
import {
	openCodeGoModels,
	openCodeGoModelSpecifier,
	withMissingFinishReasonCompat,
	OPENCODE_GO_DEFAULT_ID,
} from './opencode-go-catalog.ts';

const flash: Model<Api> = {
	id: OPENCODE_GO_DEFAULT_ID,
	name: 'DeepSeek V4.1 Flash',
	api: 'openai-completions',
	provider: 'opencode-go',
	baseUrl: 'https://opencode.ai/zen/go/v1',
	reasoning: true,
	input: ['text'],
	cost: { input: 0.22, output: 0.66, cacheRead: 0.007, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 384_000,
	compat: {
		supportsStore: false,
		supportsDeveloperRole: false,
		maxTokensField: 'max_tokens',
		requiresReasoningContentOnAssistantMessages: true,
		thinkingFormat: 'deepseek',
	},
};

describe('OpenCode Go default model', () => {
	test('runs DeepSeek V4.1 Flash, which OpenCode Go still serves', () => {
		expect(openCodeGoModelSpecifier).toBe('opencode-go/deepseek-v4.1-flash');
	});

	test('registers the default model so useModel can resolve it', () => {
		expect(openCodeGoModels.map((model) => model.id)).toContain(OPENCODE_GO_DEFAULT_ID);
	});
});

describe('withMissingFinishReasonCompat', () => {
	test('marks openai-completions models as not requiring finish_reason', () => {
		const [patched] = withMissingFinishReasonCompat([flash]);
		expect(patched?.compat).toMatchObject({
			...flash.compat,
			supportsFinishReason: false,
		});
	});

	test('leaves non-completions models unchanged', () => {
		const anthropic: Model<Api> = {
			...flash,
			id: 'minimax-m3',
			api: 'anthropic-messages',
			compat: undefined,
		};

		expect(withMissingFinishReasonCompat([anthropic])).toEqual([anthropic]);
	});
});
