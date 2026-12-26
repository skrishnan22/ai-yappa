import { describe, expect, test } from 'vitest';
import {
	formatThreadContext,
	loadThreadContext,
	THREAD_CONTEXT_MAX_PAGES,
	THREAD_CONTEXT_TRUNCATED_NOTE,
} from './thread-context.ts';

describe('formatThreadContext', () => {
	test('skips bot messages and blank text', () => {
		expect(
			formatThreadContext([
				{ user: 'U1', text: 'hello' },
				{ user: 'U_BOT', bot_id: 'B1', text: 'I am a bot' },
				{ user: 'U2', text: '  ' },
				{ user: 'U2', text: 'follow up' },
			]),
		).toBe('<@U1>: hello\n<@U2>: follow up');
	});

	test('keeps the tail when over the cap', () => {
		const formatted = formatThreadContext(
			[
				{ user: 'U1', text: 'aaaa' },
				{ user: 'U2', text: 'bbbb' },
			],
			{ cap: 6 },
		);

		expect(formatted.length).toBe(6);
		expect(formatted.endsWith('bbbb')).toBe(true);
	});

	test('when truncated, keeps the root and the newest tail under the cap, then the note', () => {
		const messages = Array.from({ length: 400 }, (_, i) => ({ user: 'U1', text: `m${i}` }));
		const formatted = formatThreadContext(messages, { cap: 200, truncated: true });

		expect(formatted.length).toBeLessThanOrEqual(200);
		expect(formatted.startsWith('<@U1>: m0\n')).toBe(true);
		expect(formatted.endsWith(`<@U1>: m399\n${THREAD_CONTEXT_TRUNCATED_NOTE}`)).toBe(true);
	});

	test('when truncated and short, keeps every message and adds the note', () => {
		expect(
			formatThreadContext(
				[
					{ user: 'U1', text: 'fix the login' },
					{ user: 'U2', text: 'still broken' },
				],
				{ truncated: true },
			),
		).toBe(`<@U1>: fix the login\n<@U2>: still broken\n${THREAD_CONTEXT_TRUNCATED_NOTE}`);
	});

	test('when truncated, cuts a root longer than the cap and still adds the note', () => {
		const formatted = formatThreadContext([{ user: 'U1', text: 'x'.repeat(500) }], {
			cap: 200,
			truncated: true,
		});

		expect(formatted.length).toBe(200);
		expect(formatted.endsWith(`x\n${THREAD_CONTEXT_TRUNCATED_NOTE}`)).toBe(true);
	});
});

describe('loadThreadContext', () => {
	test('returns undefined when only bot messages exist', async () => {
		const context = await loadThreadContext(
			{
				conversations: {
					async replies() {
						return { messages: [{ bot_id: 'B1', text: 'hi' }] };
					},
				},
			},
			{ channelId: 'C1', threadTs: '1.2' },
		);

		expect(context).toBeUndefined();
	});

	test('formats human replies from conversations.replies', async () => {
		const context = await loadThreadContext(
			{
				conversations: {
					async replies(args) {
						expect(args).toEqual({ channel: 'C1', ts: '1.2', limit: 100 });

						return { messages: [{ user: 'U1', text: 'please fix the login' }] };
					},
				},
			},
			{ channelId: 'C1', threadTs: '1.2' },
		);

		expect(context).toBe('<@U1>: please fix the login');
	});

	test('follows next_cursor so recent replies are included', async () => {
		const cursors: Array<string | undefined> = [];

		const context = await loadThreadContext(
			{
				conversations: {
					async replies(args) {
						cursors.push(args.cursor);

						if (args.cursor === undefined) {
							return {
								messages: [{ user: 'U1', text: 'old request' }],
								response_metadata: { next_cursor: 'page-2' },
							};
						}

						return { messages: [{ user: 'U2', text: 'recent follow-up' }] };
					},
				},
			},
			{ channelId: 'C1', threadTs: '1.2' },
		);

		expect(cursors).toEqual([undefined, 'page-2']);
		expect(context).toBe('<@U1>: old request\n<@U2>: recent follow-up');
	});

	test('keeps the pages that arrived when a later page fails', async () => {
		const context = await loadThreadContext(
			{
				conversations: {
					async replies({ cursor }) {
						if (cursor) throw new Error('The operation was aborted');

						return {
							messages: [
								{ user: 'U1', text: 'please fix the login' },
								{ user: 'U2', text: 'it 500s' },
							],
							response_metadata: { next_cursor: 'page-2' },
						};
					},
				},
			},
			{ channelId: 'C1', threadTs: '1.2' },
		);

		expect(context).toBe(
			`<@U1>: please fix the login\n<@U2>: it 500s\n${THREAD_CONTEXT_TRUNCATED_NOTE}`,
		);
	});

	test('rejects when the first page fails', async () => {
		await expect(
			loadThreadContext(
				{
					conversations: {
						async replies() {
							throw new Error('The operation was aborted');
						},
					},
				},
				{ channelId: 'C1', threadTs: '1.2' },
			),
		).rejects.toThrow('aborted');
	});

	test('stops paging at the documented ceiling', async () => {
		let pages = 0;
		await loadThreadContext(
			{
				conversations: {
					async replies() {
						pages++;

						return {
							messages: [{ user: 'U1', text: `m${pages}` }],
							response_metadata: { next_cursor: 'more' },
						};
					},
				},
			},
			{ channelId: 'C1', threadTs: '1.2' },
		);
		expect(pages).toBe(THREAD_CONTEXT_MAX_PAGES);
	});
});
