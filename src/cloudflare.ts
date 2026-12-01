// Worker-level Cloudflare code lives here; HTTP routing stays in src/app.ts.
//
//   - Named exports become top-level Worker exports — e.g. application-owned
//     Durable Object classes (declare their bindings in wrangler.jsonc).
//   - An optional default export adds non-HTTP handlers: scheduled (cron),
//     queue consumers, inbound email, etc. (never `fetch`).
//
// https://flueframework.com/docs/guide/cloudflare-target/#extending-cloudflarets-entrypoint

import { dispatch, setProvider } from '@flue/runtime';
import { env } from 'cloudflare:workers';
import { createOpenAICodexProvider } from './agents/openai-codex-route.ts';
import { setAutomationStore } from './automations/automation-store.ts';
import { createD1AutomationStore } from './automations/d1-automation-store.ts';
import { runDueAutomations } from './automations/scheduler.ts';
import { createStartRun } from './automations/start-run.ts';
import { getSlackClient } from './channels/slack-reply.ts';
import { createSlackChannelForEnv } from './channels/slack.ts';
import { loadServerEnv } from './env.ts';
import { codexAuth } from './integrations/codex-auth/codex-auth-binding.ts';
import { createD1PlanningStore } from './planning/d1-decision-log.ts';
import { setPlanningStore } from './planning/planning-store.ts';
import { createArtifactStore } from './visuals/artifact-store.ts';
import { renderVisual } from './visuals/render.ts';
import { publicOrigin, setVisualRuntime } from './visuals/visual-runtime.ts';

export { CodexAuth } from './integrations/codex-auth/codex-auth-object.ts';

// The ChatGPT Model Route gets its access token from `CodexAuth`. This module
// is part of the one Worker bundle, and each Coworker Durable Object runs in
// an isolate that loads that bundle, so every Coworker has the provider.
// `flue run` never loads this file and stays on OpenCode Go.
setProvider(createOpenAICodexProvider(() => codexAuth(env).accessToken()));

// Planning decisions live in APP_DB. Every Coworker isolate loads this module,
// so every Coworker mounts the planning tools. `flue run` never loads this
// file, so planning tools are absent there.
setPlanningStore(createD1PlanningStore(env.APP_DB));

// Automations live in APP_DB too. The Coworker reads this holder to mount its
// automation tools and to record how a fire's submission settled.
const automations = createD1AutomationStore(env.APP_DB);

setAutomationStore(automations);

// Rendered visuals and browsing (ADR 0025) need Browser Run, the artifact
// bucket, and a public origin that serves the `/render/` templates. Without
// all three the Coworker mounts no visual tools.
const origin = publicOrigin(env);

if (env.BROWSER && env.ARTIFACTS && origin) {
	const browser = env.BROWSER;

	setVisualRuntime({
		render: ({ kind, source }) => renderVisual({ browser, origin, kind, source }),
		browser,
		artifacts: createArtifactStore(env.ARTIFACTS),
	});
} else {
	console.warn(
		'[visuals] BROWSER, ARTIFACTS, or public origin missing or invalid; visual tools are off',
	);
}

// The automation heartbeat, every minute (`triggers.crons` in wrangler.jsonc).
// Cron Triggers are static and UTC, so people's schedules are D1 rows and this
// handler only fires the ones that are due. Secrets are read here, never at
// module scope, so an isolate without them still loads.
export default {
	async scheduled(): Promise<void> {
		const serverEnv = loadServerEnv(process.env);
		const slack = getSlackClient(serverEnv.SLACK_BOT_TOKEN);
		const channel = createSlackChannelForEnv(serverEnv, () => codexAuth(env));

		await runDueAutomations({
			store: automations,
			slack,
			now: () => new Date(),
			startRun: createStartRun({
				runtime: { dispatch },
				slack,
				instanceId: (thread) => channel.instanceId(thread),
				codexAuth: () => codexAuth(env),
				now: () => new Date(),
			}),
		});
	},
};
