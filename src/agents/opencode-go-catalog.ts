import type { Api, Model } from '@earendil-works/pi-ai';
import { opencodeGoProvider } from '@earendil-works/pi-ai/providers/opencode-go';
import { setProvider } from '@flue/runtime';
import { withStreamIdleTimeout } from './model-stream-idle-timeout.ts';

// OpenCode Go stopped serving deepseek-v4-flash; pi-ai ships v4.1.
export const OPENCODE_GO_DEFAULT_ID = 'deepseek-v4.1-flash';

// ponytail: OpenCode Go often closes SSE without finish_reason. pi-ai ≥0.86
// honors compat.supportsFinishReason=false (earendil-works/pi#7062); drop when
// upstream sets this on opencode-go models.
export function withMissingFinishReasonCompat(
	models: readonly Model<Api>[],
): readonly Model<Api>[] {
	return models.map((model) => {
		if (model.api !== 'openai-completions') return model;

		return {
			...model,
			compat: { ...model.compat, supportsFinishReason: false },
		};
	});
}

export const openCodeGoModels = withMissingFinishReasonCompat(opencodeGoProvider().getModels());

export const openCodeGoModelSpecifier = `opencode-go/${OPENCODE_GO_DEFAULT_ID}`;

const inner = opencodeGoProvider();

// Flue resolves useModel() after the first render, but docs require setProvider
// at module load so flue run / harness init never see the bundled snapshot.
export const openCodeGoRouteProvider = withStreamIdleTimeout({
	...inner,
	getModels: () => openCodeGoModels,
});

setProvider(openCodeGoRouteProvider);
