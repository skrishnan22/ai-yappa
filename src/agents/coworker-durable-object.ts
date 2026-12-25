// Type-only: erased at build, so Node never loads `cloudflare:workers`.
import type { extend } from '@flue/runtime/cloudflare';

// Agents SDK options for the generated Coworker Durable Object.
//
// A reset mid-turn (deploy, eviction, a platform limit) drops the running
// attempt. Nothing resumes it until the object's alarm fires; Flue then
// retries the attempt. While a turn runs, the Agents SDK keepAlive heartbeat
// re-arms that alarm every `keepAliveIntervalMs` (default 30 s), so a turn
// sat dead for up to 30 s. 2 s bounds the wait at 2 s.
//
// The heartbeat runs only while an attempt holds keepAlive, so an idle
// conversation still has no alarm and hibernates as before.
export const COWORKER_KEEP_ALIVE_INTERVAL_MS = 2000;

type AgentClass = (new (...args: any[]) => object) & { options?: object };

/**
 * The `cloudflare` extension's `base`: the same class with
 * `keepAliveIntervalMs` set. The inherited options (`hibernate: true`) stay.
 */
export function withCoworkerAgentOptions<TBase extends AgentClass>(Base: TBase): TBase {
	const inherited = Base.options;

	return class extends Base {
		static options = { ...inherited, keepAliveIntervalMs: COWORKER_KEEP_ALIVE_INTERVAL_MS };
	};
}

type FlueCloudflareModule = { extend: typeof extend };

/**
 * The Coworker module's `cloudflare` export, or undefined outside workerd.
 * `@flue/runtime/cloudflare` imports `cloudflare:workers`, which Node
 * (`flue run`, Vitest) cannot load, so it is imported only in the Worker.
 * Tests pass `userAgent` and `load` to exercise the Worker branch.
 */
export async function coworkerCloudflareExtension({
	userAgent = globalThis.navigator?.userAgent,
	load = (): Promise<FlueCloudflareModule> => import('@flue/runtime/cloudflare'),
}: { userAgent?: string; load?: () => Promise<FlueCloudflareModule> } = {}) {
	if (userAgent !== 'Cloudflare-Workers') return undefined;

	const flue = await load();

	return flue.extend({ base: withCoworkerAgentOptions });
}
