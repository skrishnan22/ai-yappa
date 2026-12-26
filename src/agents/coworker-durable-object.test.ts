import { describe, expect, it, vi } from 'vitest';
import { cloudflare } from './coworker.ts';
import {
	COWORKER_KEEP_ALIVE_INTERVAL_MS,
	coworkerCloudflareExtension,
	withCoworkerAgentOptions,
} from './coworker-durable-object.ts';

// Stands in for the Agents SDK `Agent`, which sets `options = { hibernate: true }`
// and reads `this.constructor.options.keepAliveIntervalMs`.
class FakeAgent {
	static options = { hibernate: true };

	state = {};
}

describe('withCoworkerAgentOptions', () => {
	it('sets a 2 s keepAlive heartbeat and keeps hibernation on', () => {
		const Extended = withCoworkerAgentOptions(FakeAgent);

		expect(COWORKER_KEEP_ALIVE_INTERVAL_MS).toBe(2000);
		expect(Extended.options).toEqual({ hibernate: true, keepAliveIntervalMs: 2000 });
		expect(new Extended()).toBeInstanceOf(FakeAgent);
		expect(FakeAgent.options).toEqual({ hibernate: true });
	});
});

describe('coworkerCloudflareExtension', () => {
	it('in workerd, extends the Coworker class with withCoworkerAgentOptions', async () => {
		const extensions: unknown[] = [];

		const extension = await coworkerCloudflareExtension({
			userAgent: 'Cloudflare-Workers',
			load: async () => ({
				extend: (descriptor) => {
					extensions.push(descriptor);

					return descriptor;
				},
			}),
		});

		expect(extensions).toEqual([{ base: withCoworkerAgentOptions }]);
		expect(extension).toBe(extensions[0]);
	});

	it('outside workerd, never loads @flue/runtime/cloudflare', async () => {
		const load = vi.fn<() => Promise<never>>();
		const extension = await coworkerCloudflareExtension({ userAgent: 'Node.js/24', load });

		expect(extension).toBeUndefined();
		expect(load).not.toHaveBeenCalled();
	});

	it('leaves the Coworker cloudflare export absent under Node', () => {
		expect(cloudflare).toBeUndefined();
	});
});
