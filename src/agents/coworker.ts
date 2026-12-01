'use agent';

import { Daytona } from '@daytona/sdk';
import {
	instrument,
	observe,
	useAgentFinish,
	useAgentStart,
	useDelivery,
	useInitialData,
	useMcpConnection,
	useModel,
	usePersistentState,
	useSandbox,
	useSkill,
	useTool,
	type FlueObservation,
} from '@flue/runtime';
import * as v from 'valibot';
import { automationStore } from '../automations/automation-store.ts';
import { recordRunSettled } from '../automations/outcome.ts';
import { errorMessage, jsonValueSchema } from '../json.ts';
import {
	bindRunCard,
	publishCardEvent,
	type CardEvent,
	type RunCardState,
} from '../channels/run-card.ts';
import { getSlackClient, replyInThread } from '../channels/slack-reply.ts';
import { gitAuthorFromEnv, loadAgentEnv } from '../env.ts';
import { INTEGRATION_CATALOG, resolveIntegrationCatalog } from '../integrations/mcp-catalog.ts';
import { planningStore } from '../planning/planning-store.ts';
import { createPlanningStartup } from '../planning/planning-startup.ts';
import { findInstallationRepository, listInstallationRepositories } from '../proxy/github.ts';
import type { AuditRecord } from '../proxy/ops.ts';
import { coworkerSandbox } from '../sandboxes/coworker-sandbox.ts';
import { createContainerSandbox, daytona } from '../sandboxes/daytona.ts';
import {
	coworkerInstructions,
	hydrateIoFromDaytona,
	hydrateWorkspace,
	WORKSPACE_REPO_DIR,
} from '../sandboxes/hydrate.ts';
import { skills } from '../skills/index.ts';
import { invokedSkills } from '../skills/invocation.ts';
import { visualRuntime } from '../visuals/visual-runtime.ts';
import { visualTools } from '../visuals/visual-tools.ts';
import { attachRepoTool } from './attach-repo.ts';
import { githubTools } from './github-tools.ts';
import { acceptsImages, coworkerModel, modelChoiceSchema } from './model-choice.ts';
import { deliveredModelRoute } from './model-route.ts';
import { PLANNING_REPLY_TOOLS, planningTools } from './planning-tools.ts';
import { webSearchTools } from './web-search-tools.ts';

observe((event, context) => {
	const cardEvent = cardEventFromObservation(event);

	const published = cardEvent
		? publishCardEvent({ ...cardEvent, instanceId: context.id })
		: Promise.resolve();

	if (event.type !== 'submission_settled') return published;

	return Promise.all([published, settleAutomationRun(event)]).then(() => undefined);
});

// Only an automation fire's own submission matches a run, so a later reply in
// its thread is one indexed no-op UPDATE. No store under `flue run`.
async function settleAutomationRun(
	event: Extract<FlueObservation, { type: 'submission_settled' }>,
): Promise<void> {
	const store = automationStore();

	if (!store) return;

	const token = process.env.SLACK_BOT_TOKEN;

	try {
		await recordRunSettled({
			store,
			slack: token ? getSlackClient(token) : undefined,
			submissionId: event.submissionId,
			outcome: event.outcome,
			error: event.error?.message,
			at: new Date().toISOString(),
		});
	} catch (error) {
		// Recording is bookkeeping; a failure must not fail the settle.
		console.error(
			`[automations] Recording settle ${event.submissionId} failed: ${errorMessage(error)}`,
		);
	}
}

instrument(createPlanningStartup());

const installationRepos = {
	find: (repo: string) => findInstallationRepository(repo),
	list: () => listInstallationRepositories(),
};

// The attached repository per Coworker instance, written every render. The
// mounted sandbox factory outlives the render that created it, so it reads
// the repository here instead of from a stale closure.
const liveRepos = new Map<string, string>();

const initialDataSchema = v.object({
	channelId: v.string(),
	threadTs: v.string(),
	startedBy: v.optional(v.string()),
	startedAt: v.pipe(v.string(), v.isoTimestamp()),
	repo: v.optional(v.pipe(v.string(), v.url())),
	modelChoice: v.optional(modelChoiceSchema),
	// Set when an automation fire started this conversation.
	automationId: v.optional(v.string()),
});

export function Coworker(props: { id: string }) {
	const data = useInitialData<v.InferOutput<typeof initialDataSchema> | undefined>();

	if (!data) {
		throw new Error('This agent is created by the Slack channel dispatch.');
	}

	const delivery = useDelivery();
	const route = deliveredModelRoute(delivery);
	// A choice recorded by an older deploy that no longer validates falls back
	// to the default route instead of breaking the thread.
	const choice = v.is(modelChoiceSchema, data.modelChoice) ? data.modelChoice : undefined;
	const model = coworkerModel(choice, route === 'chatgpt');

	useModel(model.specifier, { thinkingLevel: model.thinkingLevel });

	// Fail fast with the full missing-secret list (Slack optional here — the
	// reply tool degrades to `posted: false` without a token).
	const agentEnv = loadAgentEnv();

	// An attached repo wins; older conversations carry theirs in initialData.
	const [attachedRepo, setAttachedRepo] = usePersistentState<string | null>('repo', null);
	const repo = attachedRepo ?? data.repo;

	if (repo) liveRepos.set(props.id, repo);
	else liveRepos.delete(props.id);

	// Absent under `flue run` and in deployments without Browser Run or R2.
	const visuals = visualRuntime();

	useTool(
		replyInThread(
			data,
			agentEnv.SLACK_BOT_TOKEN,
			visuals
				? (artifactId) => visuals.artifacts.get({ conversationId: props.id, artifactId })
				: undefined,
		),
	);

	// Absent under `flue run`: only the Worker entry sets the store.
	const planning = planningStore();

	if (planning) {
		for (const tool of planningTools({
			conversationId: props.id,
			channelId: data.channelId,
			threadTs: data.threadTs,
			token: agentEnv.SLACK_BOT_TOKEN,
			store: planning,
		})) {
			useTool(tool);
		}
	}

	// Assistant text never reaches Slack. If the model would stop without a
	// non-error reply_in_slack_thread call (or a posted decision card or
	// summary), send it back to work in this response.
	useAgentFinish(({ response, append }) => {
		if (hasSuccessfulSlackReply(response.toolCalls)) return;
		append({
			kind: 'signal',
			type: 'reminder',
			body: 'You ended without calling reply_in_slack_thread — nothing reached the user. Call it now with your answer.',
		});
	});
	const [runCard, setRunCard] = usePersistentState<RunCardState | null>('run-card', null);
	bindRunCard({
		instanceId: props.id,
		channelId: data.channelId,
		threadTs: data.threadTs,
		token: agentEnv.SLACK_BOT_TOKEN,
		state: runCard,
		// Mid-submission renders (appended reminders) carry no route; the card
		// keeps the route the submission latched.
		model: route ? model.label : undefined,
		thinkingLevel: route ? model.thinkingLevel : undefined,
		modelIsDefault: model.isDefault,
		persist: (state) => {
			setRunCard(state);
		},
	});
	// ponytail: conversation-scoped audit array until the D1 cross-conversation store in M4
	const [, setProxyAudit] = usePersistentState<AuditRecord[]>('proxy-audit', []);

	// Until a repo is attached there is no sandbox and no GitHub tools, so a
	// chat-only thread never creates a container. Once attached, it is permanent.
	if (repo) {
		for (const tool of githubTools({
			conversationId: props.id,
			repo,
			audit: {
				append: (record) => {
					setProxyAudit((entries) => [...entries, record]);
				},
			},
		})) {
			useTool(tool);
		}
	} else {
		useTool(
			attachRepoTool({
				directory: installationRepos,
				attach: (url) => {
					setAttachedRepo((current) => {
						if (current && current !== url) {
							throw new Error(
								`This conversation is already attached to ${current}. Start a new thread for another repository.`,
							);
						}

						return url;
					});
				},
			}),
		);
	}

	// The model activates a skill on its own when a request matches its
	// description; `/<name>` in a mention or DM makes it activate that one first.
	for (const skill of skills) {
		useSkill(skill);
	}

	const invoked =
		delivery.kind === 'signal' &&
		(delivery.type === 'slack.app_mention' || delivery.type === 'slack.direct_message')
			? invokedSkills(delivery.body, new Set(skills.map((skill) => skill.name)))
			: [];

	useAgentStart(({ append }) => {
		if (invoked.length === 0) return;

		append({
			kind: 'signal',
			type: 'skill_invoked',
			body: `The user invoked ${invoked.map((name) => `/${name}`).join(' and ')}. Before anything else, call activate_skill for ${invoked.join(' and ')}, then follow the skill for this request.`,
		});
	});
	// Same guard shape as the Slack reply: a stop without the activation goes
	// back to work. Later renders read the appended reminder as the delivery,
	// so this reminds once, alongside the reply guard.
	useAgentFinish(({ response, append }) => {
		if (hasSkillActivations(response.toolCalls, invoked.length)) return;
		append({
			kind: 'signal',
			type: 'reminder',
			body: `The user invoked ${invoked.map((name) => `/${name}`).join(' and ')}, but you have not called activate_skill. Call it now, then answer by following the skill.`,
		});
	});

	// Optional Exa / Parallel keys — same optional-secret posture as MCP catalog.
	for (const tool of webSearchTools(process.env)) {
		useTool(tool);
	}

	// Resolve MCP catalog at render (not module init). Secrets stay out of
	// loadAgentEnv so optional integrations are not boot requirements.
	const mcp = resolveIntegrationCatalog(INTEGRATION_CATALOG, process.env);

	for (const warning of mcp.warnings) {
		console.warn(warning);
	}

	for (const connection of mcp.connections) {
		const credentials =
			connection.authorization.kind === 'bearer'
				? { auth: connection.authorization.value }
				: { headers: { Authorization: `Basic ${connection.authorization.value}` } };

		useMcpConnection({
			name: connection.name,
			url: connection.url,
			...credentials,
			tools: connection.tools,
			optional: connection.optional,
		});
	}

	// Mounted in every conversation: it carries the visual tools, and gains
	// the workspace tools once a repository is attached.
	useSandbox(
		coworkerSandbox({
			cwd: WORKSPACE_REPO_DIR,
			repo: () => liveRepos.get(props.id),
			async createRepoSandbox(options) {
				const attached = liveRepos.get(props.id);

				if (!attached) throw new Error('[coworker] no repository is attached');

				const apiKey = agentEnv.DAYTONA_API_KEY;
				const client = new Daytona({ apiKey });
				const sandbox = await createContainerSandbox(client, { conversationId: options.id });
				await publishCardEvent({
					instanceId: props.id,
					type: 'hydration',
					phase: 'start',
				});

				const result = await hydrateWorkspace(hydrateIoFromDaytona(sandbox), {
					repo: attached,
					conversationId: options.id,
					git: gitAuthorFromEnv(agentEnv),
				});

				await publishCardEvent({
					instanceId: props.id,
					type: 'hydration',
					phase: 'done',
					skipped: result.skipped,
				});

				return daytona(sandbox, { cwd: WORKSPACE_REPO_DIR }).createSandbox(options);
			},
			extraTools: () =>
				visuals
					? visualTools({
							conversationId: props.id,
							...visuals,
							modelSeesImages: acceptsImages(model.specifier),
						})
					: [],
		}),
	);

	return coworkerInstructions(repo, { visuals: Boolean(visuals) });
}

Coworker.initialData = initialDataSchema;

Coworker.agentName = 'coworker';

export function hasSkillActivations(
	toolCalls: readonly { tool: string; isError: boolean }[],
	required: number,
): boolean {
	return (
		toolCalls.filter((call) => call.tool === 'activate_skill' && !call.isError).length >= required
	);
}

export function hasSuccessfulSlackReply(
	toolCalls: readonly { tool: string; isError: boolean }[],
): boolean {
	return toolCalls.some(
		(call) =>
			!call.isError &&
			(call.tool === 'reply_in_slack_thread' || PLANNING_REPLY_TOOLS.has(call.tool)),
	);
}

function cardEventFromObservation(event: FlueObservation): CardEvent | undefined {
	switch (event.type) {
		case 'submission_queued':
			return { type: 'submission_queued', submissionId: event.submissionId };
		case 'submission_running':
			return { type: 'submission_running', submissionId: event.submissionId };
		case 'tool_start': {
			if (event.submissionId === undefined) return undefined;

			return { type: 'tool_start', toolName: event.toolName, submissionId: event.submissionId };
		}

		case 'tool': {
			if (event.submissionId === undefined) return undefined;

			const rawResult = event.effectiveResult ?? event.result;

			return {
				type: 'tool',
				toolName: event.toolName,
				submissionId: event.submissionId,
				isError: event.isError,
				result: v.is(jsonValueSchema, rawResult) ? rawResult : undefined,
			};
		}

		case 'submission_settled':
			return {
				type: 'submission_settled',
				submissionId: event.submissionId,
				outcome: event.outcome,
				error: event.error?.message ?? event.errorInfo?.message,
			};
		default:
			return undefined;
	}
}
