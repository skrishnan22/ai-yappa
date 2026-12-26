import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from '@earendil-works/pi-ai';
import type { SlackBlockActionsPayload, SlackViewSubmissionPayload } from '@flue/slack';
import * as v from 'valibot';
import { afterEach, expect, test } from 'vitest';
import type { JsonValue } from '../json.ts';
import { DECIDE_ACTION, DECIDE_CALLBACK } from '../planning/card-blocks.ts';
import { memoryBucket } from '../testing/artifact-bucket.ts';
import {
	createSlackE2eHarness,
	E2E_BOT_USER_ID,
	E2E_DEFAULT_CHANNEL,
	E2E_DEFAULT_USER,
	E2E_TEAM_ID,
	type SlackE2eHarness,
} from '../testing/slack-e2e.ts';
import { createArtifactStore } from '../visuals/artifact-store.ts';
import type { VisualRuntime } from '../visuals/visual-runtime.ts';
import type { RenderVisual } from '../visuals/visual-tools.ts';

const actionBlocksSchema = v.array(
	v.object({
		elements: v.optional(
			v.array(
				v.object({
					action_id: v.optional(v.string()),
					value: v.optional(v.string()),
				}),
			),
		),
	}),
);

const openedModalSchema = v.object({
	private_metadata: v.string(),
});

let harness: SlackE2eHarness | undefined;

afterEach(async () => {
	await harness?.close();
	harness = undefined;
});

function promptText(context: TranscriptContext): string {
	return JSON.stringify(context.messages);
}

function findButtonValue(blocks: JsonValue | undefined, actionId: string): string | undefined {
	const parsed = v.safeParse(actionBlocksSchema, blocks);

	if (!parsed.success) return undefined;

	for (const block of parsed.output) {
		for (const element of block.elements ?? []) {
			if (element.action_id === actionId && element.value) return element.value;
		}
	}

	return undefined;
}

function extractArtifactId(context: TranscriptContext): string {
	const last = context.messages.at(-1);

	if (last?.role !== 'toolResult') throw new Error('expected a tool result');

	const text = last.content
		.flatMap((block) => (block.type === 'text' ? [block.text] : []))
		.join(' ');

	const match = /art_[0-9a-f]{20}/.exec(text);

	if (!match) throw new Error(`no artifact id found in tool result: ${text}`);

	return match[0];
}

test('mention -> finish-guard recovery -> run card settlement -> unmentioned follow-up with thread context', async () => {
	harness = await createSlackE2eHarness();
	let firstPrompt = '';
	let followUpPrompt = '';

	// Seed a human thread message that was never dispatched to Coworker so we prove
	// Slack's conversations.replies history actually reaches the model.
	const seeded = harness.slack.seedThreadMessage({
		user: 'U_CHARLIE',
		text: 'Pre-existing decision: keep webhook timeout under 2s.',
	});

	harness.model.setResponses([
		// First turn: model forgets to call reply_in_slack_thread; finish guard must send it back.
		(context) => {
			firstPrompt = promptText(context);

			return fauxAssistantMessage('I forgot to post this to Slack.');
		},
		(context) => {
			expect(promptText(context)).toContain('reply_in_slack_thread');

			return fauxAssistantMessage(
				fauxToolCall('reply_in_slack_thread', { text: 'First answer in thread.' }),
			);
		},
		fauxAssistantMessage('Done'),
		// Second turn: unmentioned follow-up in the same thread must carry prior thread history.
		(context) => {
			followUpPrompt = promptText(context);

			return fauxAssistantMessage(
				fauxToolCall('reply_in_slack_thread', { text: 'Second answer in thread.' }),
			);
		},
		fauxAssistantMessage('Done'),
	]);

	const first = await harness.mention({
		threadTs: seeded.threadTs,
		text: `<@${E2E_BOT_USER_ID}> summarize this thread`,
	});

	expect(first.status).toBe(200);
	expect(harness.dispatches).toHaveLength(1);
	expect(firstPrompt).toContain('Pre-existing decision: keep webhook timeout under 2s.');

	const threadAfterFirst = harness.slack.messagesInThread(first.threadTs);
	expect(threadAfterFirst.some((message) => message.text === 'First answer in thread.')).toBe(true);

	// The run card was posted and settled to a completed state via chat.update.
	const cardUpdates = harness.slack.calls.filter((call) => call.method === 'chat.update');
	expect(cardUpdates.length).toBeGreaterThanOrEqual(1);
	const settledCardText = v.parse(v.string(), cardUpdates.at(-1)?.params.text);
	expect(settledCardText).toContain('Completed');

	// Another workspace member replies without @mentioning the bot.
	const followUp = await harness.replyInThread({
		threadTs: first.threadTs,
		user: 'U_BOB',
		text: 'Can you expand on point 1?',
	});

	expect(followUp.status).toBe(200);
	expect(harness.dispatches).toHaveLength(2);
	expect(followUpPrompt).toContain('Pre-existing decision: keep webhook timeout under 2s.');
	expect(followUpPrompt).toContain('Can you expand on point 1?');

	const threadAfterSecond = harness.slack.messagesInThread(first.threadTs);
	expect(threadAfterSecond.some((message) => message.text === 'Second answer in thread.')).toBe(
		true,
	);
});

test('/grill-me planning round-trip: skill guard -> D1 card -> quiet thread -> modal Decide -> end_planning', async () => {
	harness = await createSlackE2eHarness({ planning: true });
	let continuationPrompt = '';

	harness.model.setResponses([
		// First try: skip activate_skill; Coworker's finish guard must remind it.
		fauxAssistantMessage('Let me jump straight into questions.'),
		(context) => {
			expect(promptText(context)).toContain('activate_skill');

			return fauxAssistantMessage(fauxToolCall('activate_skill', { name: 'grill-me' }));
		},
		() =>
			fauxAssistantMessage(
				fauxToolCall('ask_decision', {
					question: 'Which auth mechanism should we ship?',
					recommendation: 'Use OAuth PKCE for simplicity.',
					choices: [
						{ id: 'pkce', label: 'OAuth PKCE' },
						{ id: 'pat', label: 'Static token' },
					],
				}),
			),
		fauxAssistantMessage('Waiting for decision.'),
		// Continuation after the user submits the Decide modal.
		(context) => {
			continuationPrompt = promptText(context);

			return fauxAssistantMessage(fauxToolCall('end_planning', {}));
		},
		fauxAssistantMessage('Planning finished.'),
		// Post-planning unmentioned reply should reach Coworker again.
		() =>
			fauxAssistantMessage(
				fauxToolCall('reply_in_slack_thread', { text: 'Back to normal replies.' }),
			),
		fauxAssistantMessage('Done'),
	]);

	const started = await harness.mention({
		text: `<@${E2E_BOT_USER_ID}> /grill-me decide auth mechanism`,
	});

	expect(started.status).toBe(200);
	expect(harness.dispatches).toHaveLength(1);

	const cardMessage = harness.slack
		.messagesInThread(started.threadTs)
		.find((message) => findButtonValue(message.blocks, DECIDE_ACTION));

	expect(cardMessage).toBeDefined();

	const decideValue = findButtonValue(cardMessage?.blocks, DECIDE_ACTION);
	expect(decideValue).toBeDefined();

	// While planning is active, unmentioned thread chatter must be dropped without dispatching.
	const quietReply = await harness.replyInThread({
		threadTs: started.threadTs,
		user: 'U_BOB',
		text: 'Side discussion while thinking',
	});

	expect(quietReply.status).toBe(200);
	expect(harness.dispatches).toHaveLength(1);

	// User clicks the Decide button -> opens the real Decide modal via views.open.
	const clickPayload: SlackBlockActionsPayload = {
		type: 'block_actions',
		team: { id: E2E_TEAM_ID },
		api_app_id: 'A_E2E',
		container: {
			type: 'message',
			channel_id: E2E_DEFAULT_CHANNEL,
			message_ts: cardMessage?.ts ?? '',
			thread_ts: started.threadTs,
		},
		trigger_id: 'trig-e2e-1',
		user: { id: E2E_DEFAULT_USER, team_id: E2E_TEAM_ID },
		actions: [{ type: 'button', action_id: DECIDE_ACTION, value: decideValue ?? '' }],
	};

	const clickResponse = await harness.sendInteraction(clickPayload);
	expect(clickResponse.status).toBe(200);
	expect(harness.slack.openedViews).toHaveLength(1);

	const openedView = v.parse(openedModalSchema, harness.slack.openedViews[0]);

	// User submits the modal picking "pkce" -> writes D1, redraws card, dispatches continuation.
	const submitPayload: SlackViewSubmissionPayload = {
		type: 'view_submission',
		team: { id: E2E_TEAM_ID },
		api_app_id: 'A_E2E',
		user: { id: E2E_DEFAULT_USER, team_id: E2E_TEAM_ID },
		view: {
			id: 'V_E2E_1',
			callback_id: DECIDE_CALLBACK,
			private_metadata: openedView.private_metadata,
			blocks: [{ block_id: 'choice' }, { block_id: 'custom' }, { block_id: 'reasoning' }],
			state: {
				values: {
					choice: { choice: { selected_option: { value: 'pkce' } } },
					custom: { custom: { value: null } },
					reasoning: { reasoning: { value: 'Works cleanly in mobile and web.' } },
				},
			},
		},
	};

	const submitResponse = await harness.sendInteraction(submitPayload);
	expect(submitResponse.status).toBe(200);
	expect(harness.dispatches).toHaveLength(2);
	expect(continuationPrompt).toContain('OAuth PKCE');
	expect(continuationPrompt).toContain('Works cleanly in mobile and web.');

	// Card was redrawn with the decision and end_planning posted the summary.
	expect(cardMessage?.text).toContain('OAuth PKCE');

	const summaryPosted = harness.slack
		.messagesInThread(started.threadTs)
		.some(
			(message) =>
				message.ts !== cardMessage?.ts &&
				message.text.includes('D1') &&
				message.text.includes('OAuth PKCE'),
		);

	expect(summaryPosted).toBe(true);

	// After end_planning, unmentioned replies resume reaching Coworker.
	const afterEnd = await harness.replyInThread({
		threadTs: started.threadTs,
		user: 'U_BOB',
		text: 'Now write the PR',
	});

	expect(afterEnd.status).toBe(200);
	expect(harness.dispatches).toHaveLength(3);

	const resumedReply = harness.slack
		.messagesInThread(started.threadTs)
		.some((message) => message.text === 'Back to normal replies.');

	expect(resumedReply).toBe(true);
});

test('visual renders upload multiple PNGs to the Slack thread in order', async () => {
	const pngOne = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 1, 1]);
	const pngTwo = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 2, 2, 2]);
	const preview = new Uint8Array([255, 216, 255, 224, 9, 9]);
	let renderCount = 0;

	const render: RenderVisual = async () => ({
		png: renderCount++ === 0 ? pngOne : pngTwo,
		preview,
		width: 400,
		height: 300,
	});

	const browser: VisualRuntime['browser'] = {
		async fetch() {
			throw new Error('Unexpected browser.fetch call in render_visual E2E test');
		},
		async quickAction() {
			throw new Error('Unexpected browser.quickAction call in render_visual E2E test');
		},
	};

	harness = await createSlackE2eHarness({
		visuals: {
			render,
			browser,
			artifacts: createArtifactStore(memoryBucket()),
		},
	});

	let firstArtifact = '';
	let secondArtifact = '';
	let replyResult = '';

	harness.model.setResponses([
		() =>
			fauxAssistantMessage(
				fauxToolCall('render_visual', {
					kind: 'mermaid',
					source: 'flowchart LR\nA-->B',
					title: 'Flow',
				}),
			),
		(context) => {
			firstArtifact = extractArtifactId(context);

			return fauxAssistantMessage(
				fauxToolCall('render_visual', {
					kind: 'mermaid',
					source: 'flowchart LR\nB-->C',
					title: 'Latency',
				}),
			);
		},
		(context) => {
			secondArtifact = extractArtifactId(context);

			return fauxAssistantMessage(
				fauxToolCall('reply_in_slack_thread', {
					text: 'Here are both visuals.',
					images: [
						{ artifactId: firstArtifact, title: 'Flow', altText: 'Flow diagram' },
						{ artifactId: secondArtifact, title: 'Latency', altText: 'Latency diagram' },
					],
				}),
			);
		},
		(context) => {
			replyResult = promptText(context);

			return fauxAssistantMessage('Done');
		},
	]);

	const started = await harness.mention({
		text: `<@${E2E_BOT_USER_ID}> render two diagrams`,
	});

	expect(started.status).toBe(200);
	expect(harness.slack.completedUploads).toHaveLength(1);

	const upload = harness.slack.completedUploads[0];
	expect(upload?.channelId).toBe(E2E_DEFAULT_CHANNEL);
	expect(upload?.threadTs).toBe(started.threadTs);
	expect(upload?.files.map((file) => file.title)).toEqual(['Flow', 'Latency']);

	const firstFileId = upload?.files[0]?.id ?? '';
	const secondFileId = upload?.files[1]?.id ?? '';
	expect(harness.slack.uploadedBytes.get(firstFileId)).toEqual(pngOne);
	expect(harness.slack.uploadedBytes.get(secondFileId)).toEqual(pngTwo);
	expect(replyResult).toContain('"posted":true');
});

test('$model: refuses unavailable ChatGPT at ingress and latches chosen model across follow-ups', async () => {
	harness = await createSlackE2eHarness();
	const seenBodies: string[] = [];

	// 1. Unavailable ChatGPT model is refused at Slack ingress without creating a Coworker.
	const refused = await harness.mention({
		text: `<@${E2E_BOT_USER_ID}> $model:sol hello`,
	});

	expect(refused.status).toBe(200);
	expect(harness.dispatches).toHaveLength(0);

	const refusalPosted = harness.slack
		.messagesInThread(refused.threadTs)
		.some((message) => message.text.includes("ChatGPT isn't connected"));

	expect(refusalPosted).toBe(true);

	// 2. Valid $model:kimi starts the thread on kimi-k3 and strips the directive from the prompt.
	harness.model.setResponses([
		(context) => {
			seenBodies.push(promptText(context));

			return fauxAssistantMessage(
				fauxToolCall('reply_in_slack_thread', { text: 'Running on Kimi.' }),
			);
		},
		fauxAssistantMessage('Done'),
		// 3. Follow-up containing $model:deepseek keeps kimi-k3 and passes the text verbatim.
		(context) => {
			seenBodies.push(promptText(context));

			return fauxAssistantMessage(
				fauxToolCall('reply_in_slack_thread', { text: 'Still on Kimi.' }),
			);
		},
		fauxAssistantMessage('Done'),
	]);

	const started = await harness.mention({
		text: `<@${E2E_BOT_USER_ID}> $model:kimi check this`,
	});

	expect(started.status).toBe(200);
	expect(harness.dispatches).toHaveLength(1);

	await harness.replyInThread({
		threadTs: started.threadTs,
		text: '$model:deepseek should stay plain text',
	});

	expect(harness.dispatches).toHaveLength(2);

	// Every model call across both turns ran on the latched kimi-k3 model.
	expect(harness.requestedModels.length).toBeGreaterThanOrEqual(2);
	expect(new Set(harness.requestedModels)).toEqual(new Set(['opencode-go/kimi-k3']));
	expect(seenBodies[0]).toContain(`\\n&lt;@${E2E_BOT_USER_ID}&gt; check this\\n</signal>`);
	expect(seenBodies[1]).toContain('\\n$model:deepseek should stay plain text\\n</signal>');
});
