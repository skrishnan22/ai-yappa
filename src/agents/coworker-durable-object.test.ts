import { describe, expect, it } from 'vitest';
import { cloudflare } from './coworker.ts';
import {
	COWORKER_KEEP_ALIVE_INTERVAL_MS,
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

describe('Coworker cloudflare export', () => {
	it('is absent under Node, where cloudflare:workers cannot load', () => {
		expect(cloudflare).toBeUndefined();
	});
});
