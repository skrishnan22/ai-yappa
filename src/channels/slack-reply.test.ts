import * as slack from '@slack/web-api';
import * as v from 'valibot';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
	__resetSlackClientForTests,
	getSlackClient,
	replyInThread,
	slackFetch,
} from './slack-reply.ts';
import type { JsonValue } from '../json.ts';
import { stubSlackApi } from './testing/slack-api-stub.ts';

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	__resetSlackClientForTests();
});

describe('slackFetch', () => {
	test('can be called unbound', async () => {
		const original = globalThis.fetch;
		const seen: Array<{ input: Parameters<typeof fetch>[0]; init?: RequestInit }> = [];
		globalThis.fetch = async (
			input: Parameters<typeof fetch>[0],
			init?: Parameters<typeof fetch>[1],
		) => {
			seen.push({ input, init });

			return new Response('{}', { status: 200 });
		};

		try {
			await slackFetch('https://slack.com/api/chat.postMessage', { method: 'POST' });
			expect(seen).toEqual([
				{ input: 'https://slack.com/api/chat.postMessage', init: { method: 'POST' } },
			]);
		} finally {
			globalThis.fetch = original;
		}
	});

	test('maps redirect error to manual before calling fetch', async () => {
		const original = globalThis.fetch;
		const seen: Array<RequestInit | undefined> = [];
		globalThis.fetch = async (
			_input: Parameters<typeof fetch>[0],
			init?: Parameters<typeof fetch>[1],
		) => {
			seen.push(init);

			return new Response('{}', { status: 200 });
		};

		try {
			await slackFetch('https://slack.com/api/chat.postMessage', { redirect: 'error' });
			expect(seen).toEqual([{ redirect: 'manual' }]);
		} finally {
			globalThis.fetch = original;
		}
	});
});

describe('slack WebClient factory', () => {
	test('importing the module does not construct a client without a token', async () => {
		vi.stubEnv('SLACK_BOT_TOKEN', '');
		const WebClient = slack.WebClient;

		const constructor = vi.spyOn(slack, 'WebClient').mockImplementation(function (...args) {
			return new WebClient(...args);
		});

		vi.resetModules();

		try {
			const fresh = await import('./slack-reply.ts');
			expect(constructor).not.toHaveBeenCalled();

			fresh.getSlackClient('xoxb-test');
			expect(constructor).toHaveBeenCalledOnce();
		} finally {
			constructor.mockRestore();
		}
	});

	test('replaces the cached client when the validated token changes', async () => {
		const calls = stubSlackApi();

		await getSlackClient('xoxb-first').chat.postMessage({ channel: 'C1', text: 'a' });
		await getSlackClient('xoxb-second').chat.postMessage({ channel: 'C1', text: 'b' });
		expect(calls.map((call) => call.token)).toEqual(['xoxb-first', 'xoxb-second']);
	});

	test('uses the local fallback when no Slack token was supplied', async () => {
		const tool = replyInThread({ channelId: 'C-local', threadTs: '1.2' });
		await expect(
			tool.run({
				data: { text: 'local **reply**' },
				toolCallId: 'local',
				log: { info() {}, warn() {}, error() {} },
			}),
		).resolves.toEqual({
			output: {
				posted: false,
				text: 'local **reply**',
				blocks: null,
				channel: null,
				ts: null,
				images: null,
			},
		});
	});

	test('requires complete operational identifiers in the reply tool contract', () => {
		const tool = replyInThread({ channelId: 'C-local', threadTs: '1.2' });

		expect(tool.description).toMatch(/full exact operational identifiers/i);
		expect(tool.description).toMatch(/trace IDs, request IDs, commit hashes/i);
		expect(tool.description).toMatch(/never abbreviate.*\.\.\.|…/i);
		expect(tool.description).not.toMatch(/standard Markdown accepted by Slack/i);
	});

	test.each([
		'Completed at **17:43:23.056Z**. Inline `**requestId**`.\n```text\n**traceId**\n```\n_italic_ and [link](https://example.com)',
		'[example]',
		'{name}',
		'true',
		'false',
	])('submits Markdown unchanged through markdown_text: %s', async (text) => {
		const calls = stubSlackApi();
		const tool = replyInThread({ channelId: 'C-test', threadTs: '2.3' }, 'xoxb-injected');

		await expect(
			tool.run({
				data: { text },
				toolCallId: 'post-formatted',
				log: { info() {}, warn() {}, error() {} },
			}),
		).resolves.toEqual({
			output: { posted: true, text, blocks: null, channel: null, ts: null, images: null },
		});
		expect(calls.map((call) => call.params)).toEqual([
			{
				channel: 'C-test',
				thread_ts: '2.3',
				markdown_text: text,
				unfurl_links: false,
				unfurl_media: false,
			},
		]);
		expect(calls[0]?.params).not.toHaveProperty('text');
	});

	test.each([
		'p95 latency fell from 480 ms on Monday to 210 ms on Wednesday.',
		'[example]',
		'{name}',
		'true',
		'false',
	])('posts validated blocks with unchanged text fallback: %s', async (text) => {
		const calls = stubSlackApi();
		const tool = replyInThread({ channelId: 'C-test', threadTs: '2.3' }, 'xoxb-injected');

		const data = v.parse(tool.input, {
			text,
			blocks: [
				{ type: 'markdown', text: 'Latency after the cache change:' },
				{
					type: 'data_visualization',
					title: 'p95 latency (ms)',
					chart: {
						type: 'line',
						series: [
							{
								name: 'p95',
								data: [
									{ label: 'Mon', value: 480 },
									{ label: 'Tue', value: 320 },
									{ label: 'Wed', value: 210 },
								],
							},
						],
						axis_config: { categories: ['Mon', 'Tue', 'Wed'], y_label: 'ms' },
					},
				},
			],
		});

		await expect(
			tool.run({ data, toolCallId: 'post-blocks', log: { info() {}, warn() {}, error() {} } }),
		).resolves.toEqual({
			output: {
				posted: true,
				text: data.text,
				blocks: null,
				channel: null,
				ts: null,
				images: null,
			},
		});
		expect(calls.map((call) => call.params)).toEqual([
			{
				channel: 'C-test',
				thread_ts: '2.3',
				text: data.text,
				blocks: data.blocks,
				unfurl_links: false,
				unfurl_media: false,
			},
		]);
		expect(calls[0]?.params).not.toHaveProperty('markdown_text');
	});

	test('posts normalized table cells and header text', async () => {
		const calls = stubSlackApi();
		const tool = replyInThread({ channelId: 'C-test', threadTs: '2.3' }, 'xoxb-injected');

		const data = v.parse(tool.input, {
			text: 'lint took 1.5 minutes on 09/23.',
			blocks: [
				{ type: 'header', text: 'Results' },
				{
					type: 'data_table',
					caption: 'Results',
					rows: [
						['Job', 'When', 'Minutes'],
						['lint', '09/23', 1.5],
					],
				},
			],
		});

		await expect(
			tool.run({
				data,
				toolCallId: 'post-cells',
				log: { info() {}, warn() {}, error() {} },
			}),
		).resolves.toEqual({
			output: {
				posted: true,
				text: data.text,
				blocks: null,
				channel: null,
				ts: null,
				images: null,
			},
		});
		expect(calls.map((call) => call.params)).toEqual([
			{
				channel: 'C-test',
				thread_ts: '2.3',
				text: data.text,
				blocks: [
					{ type: 'header', text: { type: 'plain_text', text: 'Results' } },
					{
						type: 'data_table',
						caption: 'Results',
						rows: [
							[
								{ type: 'raw_text', text: 'Job' },
								{ type: 'raw_text', text: 'When' },
								{ type: 'raw_text', text: 'Minutes' },
							],
							[
								{ type: 'raw_text', text: 'lint' },
								{ type: 'raw_text', text: '09/23' },
								{ type: 'raw_number', value: 1.5 },
							],
						],
					},
				],
				unfurl_links: false,
				unfurl_media: false,
			},
		]);
	});

	test('returns validated blocks without posting when no Slack token was supplied', async () => {
		const tool = replyInThread({ channelId: 'C-local', threadTs: '1.2' });
		const blocks = [{ type: 'divider' as const }];

		await expect(
			tool.run({
				data: { text: 'fallback', blocks },
				toolCallId: 'local-blocks',
				log: { info() {}, warn() {}, error() {} },
			}),
		).resolves.toEqual({
			output: { posted: false, text: 'fallback', blocks, channel: null, ts: null, images: null },
		});
	});

	test('rejects unsupported blocks at the tool input boundary', () => {
		const tool = replyInThread({ channelId: 'C-local', threadTs: '1.2' });

		const result = v.safeParse(tool.input, {
			text: 'look',
			blocks: [{ type: 'image', image_url: 'https://attacker.example/pixel.png', alt_text: 'x' }],
		});

		expect(result.success).toBe(false);
	});

	test('posts with the injected token and thread reference', async () => {
		const calls = stubSlackApi();
		const tool = replyInThread({ channelId: 'C-test', threadTs: '2.3' }, 'xoxb-injected');
		await expect(
			tool.run({
				data: { text: 'hello Slack' },
				toolCallId: 'post',
				log: { info() {}, warn() {}, error() {} },
			}),
		).resolves.toEqual({
			output: {
				posted: true,
				text: 'hello Slack',
				blocks: null,
				channel: null,
				ts: null,
				images: null,
			},
		});
		expect(calls.map((call) => call.params)).toEqual([
			{
				channel: 'C-test',
				thread_ts: '2.3',
				markdown_text: 'hello Slack',
				unfurl_links: false,
				unfurl_media: false,
			},
		]);
	});

	test('paragraphizes a single-line text reply before posting', async () => {
		const calls = stubSlackApi();
		const tool = replyInThread({ channelId: 'C-test', threadTs: '2.3' }, 'xoxb-injected');

		const text =
			'Deploying at 04:00 UTC and completing by 05:30, the rollout has now reached every region. Quiet hours held across all clusters and no alert fired during the window.';

		await expect(
			tool.run({
				data: { text },
				toolCallId: 'post-paragraphs',
				log: { info() {}, warn() {}, error() {} },
			}),
		).resolves.toEqual({
			output: {
				posted: true,
				text: text.replace('. Quiet', '.\n\nQuiet'),
				blocks: null,
				channel: null,
				ts: null,
				images: null,
			},
		});
		expect(calls.map((call) => call.params)).toEqual([
			{
				channel: 'C-test',
				thread_ts: '2.3',
				markdown_text: text.replace('. Quiet', '.\n\nQuiet'),
				unfurl_links: false,
				unfurl_media: false,
			},
		]);
	});
});

describe('reply images', () => {
	const artifact = {
		artifactId: 'art_00000000000000000001',
		png: new Uint8Array([1, 2]),
		title: 'Flow',
	};

	const findArtifact = async (artifactId: string) =>
		artifactId === artifact.artifactId ? artifact : undefined;

	const log = { info() {}, warn() {}, error() {} };

	test('starts image reads together and waits for all of them before posting', async () => {
		const calls = stubSlackApi(async (call): Promise<Record<string, JsonValue>> => {
			if (call.method === 'files.getUploadURLExternal') {
				return { ok: true, upload_url: 'https://files.slack.com/upload/v1/abc', file_id: 'F1' };
			}

			return { ok: true };
		});

		const pending = Promise.withResolvers<void>();
		const requested: string[] = [];

		const tool = replyInThread(
			{ channelId: 'C1', threadTs: '1.2' },
			'xoxb-test',
			async (artifactId) => {
				requested.push(artifactId);

				if (artifactId === artifact.artifactId) await pending.promise;

				return { ...artifact, artifactId };
			},
		);

		const ids = [artifact.artifactId, 'art_00000000000000000002'];

		const data = v.parse(tool.input, {
			text: 'Flows',
			images: ids.map((artifactId) => ({ artifactId, altText: 'A flow.' })),
		});

		const result = tool.run({ data, toolCallId: 'parallel', log });

		try {
			expect(requested).toEqual(ids);
			expect(calls).toEqual([]);
		} finally {
			pending.resolve();
			await result;
		}

		expect(calls[0]?.method).toBe('chat.postMessage');
	});

	test('an unknown or expired artifact posts nothing', async () => {
		const calls = stubSlackApi();
		const tool = replyInThread({ channelId: 'C1', threadTs: '1.2' }, 'xoxb-test', findArtifact);

		const data = v.parse(tool.input, {
			text: 'Flow',
			images: [{ artifactId: 'art_99999999999999999999', altText: 'A flow.' }],
		});

		await expect(tool.run({ data, toolCallId: 'missing', log })).rejects.toThrow(
			/unknown or expired.*Nothing was posted/,
		);
		expect(calls).toEqual([]);
	});

	test('posts the message, then shares the images in the thread', async () => {
		const calls = stubSlackApi(async (call): Promise<Record<string, JsonValue>> => {
			if (call.method === 'files.getUploadURLExternal') {
				return { ok: true, upload_url: 'https://files.slack.com/upload/v1/abc', file_id: 'F1' };
			}

			return { ok: true, channel: 'C1', ts: '9.9' };
		});

		const tool = replyInThread({ channelId: 'C1', threadTs: '1.2' }, 'xoxb-test', findArtifact);

		const data = v.parse(tool.input, {
			text: 'Here is the flow.',
			images: [{ artifactId: artifact.artifactId, altText: 'A flow.' }],
		});

		await expect(tool.run({ data, toolCallId: 'post', log })).resolves.toMatchObject({
			output: { posted: true, images: { posted: true, fileIds: ['F1'], error: null } },
		});
		expect(calls.map((call) => call.method)).toEqual([
			'chat.postMessage',
			'files.getUploadURLExternal',
			'/upload/v1/abc',
			'files.completeUploadExternal',
		]);
		expect(calls[1]?.params).toMatchObject({ alt_txt: 'A flow.' });
		expect(calls[3]?.params).toMatchObject({ channel_id: 'C1', thread_ts: '1.2' });
	});

	test('an upload failure is reported without failing the posted reply', async () => {
		stubSlackApi(async (call): Promise<Record<string, JsonValue>> =>
			call.method === 'files.getUploadURLExternal'
				? { ok: false, error: 'not_in_channel' }
				: { ok: true, channel: 'C1', ts: '9.9' },
		);
		const tool = replyInThread({ channelId: 'C1', threadTs: '1.2' }, 'xoxb-test', findArtifact);

		const data = v.parse(tool.input, {
			text: 'Here is the flow.',
			images: [{ artifactId: artifact.artifactId, altText: 'A flow.' }],
		});

		await expect(tool.run({ data, toolCallId: 'fail', log })).resolves.toMatchObject({
			output: {
				posted: true,
				images: {
					posted: false,
					fileIds: [],
					error: expect.stringMatching(/not_in_channel.*Do not post the message again/),
				},
			},
		});
	});

	test('limits a reply to five images', () => {
		const tool = replyInThread({ channelId: 'C1', threadTs: '1.2' }, 'xoxb-test', findArtifact);
		const image = { artifactId: artifact.artifactId, altText: 'A flow.' };

		expect(
			v.safeParse(tool.input, { text: 'x', images: Array.from({ length: 6 }, () => image) })
				.success,
		).toBe(false);
	});
});
