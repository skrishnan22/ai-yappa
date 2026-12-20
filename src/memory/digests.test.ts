import { describe, expect, test } from 'vitest';
import {
	createDigestStore,
	ftsQuery,
	FTS_QUERY_MAX_WORDS,
	type ConversationDigest,
} from './digests.ts';
import { openTestDatabase } from '../testing/d1.ts';

function digest(overrides: Partial<ConversationDigest>): ConversationDigest {
	return {
		id: 'conv-1:Ev1',
		conversationId: 'conv-1',
		channelId: 'C_PUBLIC',
		channelVisibility: 'public',
		threadTs: '1.1',
		invokerUserIds: ['U_A'],
		requests: 'why is checkout-test flaky?',
		replies: 'It is a race in cart.ts; opened PR 412.',
		toolsUsed: 'bash×9, open_pull_request×1',
		prUrl: 'https://github.com/o/r/pull/412',
		createdAt: '2026-09-01T00:00:00.000Z',
		...overrides,
	};
}

describe('ftsQuery', () => {
	test('preserves compound names as quoted phrases', () => {
		expect(ftsQuery('checkout-test cart.ts src/cart')).toBe(
			'"checkout-test" OR "cart.ts" OR "src/cart"',
		);
	});
	test('quotes words and drops FTS operators and punctuation', () => {
		expect(ftsQuery('c++ "crash" AND (NEAR -flaky*')).toBe(
			'"c" OR "crash" OR "AND" OR "NEAR" OR "flaky"',
		);
		expect(ftsQuery('  ?? ')).toBeUndefined();
	});

	test('collapses duplicate words case-insensitively, keeping the first spelling', () => {
		expect(ftsQuery('flaky Flaky FLAKY test')).toBe('"flaky" OR "test"');
	});

	test('keeps at most FTS_QUERY_MAX_WORDS distinct words', () => {
		const words = Array.from({ length: 100 }, (_, i) => `word${i}`);

		const result = ftsQuery(words.join(' '));

		expect(result?.split(' OR ')).toHaveLength(FTS_QUERY_MAX_WORDS);
		expect(result?.split(' OR ')).toEqual(
			words.slice(0, FTS_QUERY_MAX_WORDS).map((word) => `"${word}"`),
		);
	});
});

describe('DigestStore', () => {
	test('specific names exclude partial matches before the result limit', async () => {
		const db = await openTestDatabase();
		const store = createDigestStore(db);

		await store.upsert(
			digest({ id: 'checkout', conversationId: 'checkout', requests: 'checkout', replies: '' }),
		);
		await store.upsert(
			digest({ id: 'test', conversationId: 'test', requests: 'test', replies: '' }),
		);
		await store.upsert(digest({ id: 'exact', conversationId: 'exact' }));

		const hits = await store.search('checkout-test', 'C_PUBLIC', 1);

		expect(hits.map((hit) => hit.conversationId)).toEqual(['exact']);
	});

	test('search finds public digests and the current private channel only', async () => {
		const db = await openTestDatabase();
		const store = createDigestStore(db);

		await store.upsert(digest({ id: 'a', conversationId: 'a', channelId: 'C_PUBLIC' }));
		await store.upsert(
			digest({ id: 'b', conversationId: 'b', channelId: 'C_SECRET', channelVisibility: 'private' }),
		);
		await store.upsert(
			digest({ id: 'c', conversationId: 'c', channelId: 'C_OTHER', channelVisibility: 'private' }),
		);

		const fromSecret = await store.search('flaky checkout', 'C_SECRET', 10);

		expect(fromSecret.map((hit) => hit.conversationId).toSorted()).toEqual(['a', 'b']);
		expect(fromSecret[0]?.snippet).toMatch(/flaky|checkout/);

		const fromPublic = await store.search('flaky', 'C_PUBLIC', 10);

		expect(fromPublic.map((hit) => hit.conversationId)).toEqual(['a']);
	});

	test('search tolerates operator-laden input', async () => {
		const db = await openTestDatabase();
		const store = createDigestStore(db);

		await store.upsert(digest({}));

		await expect(store.search('c++ "crash" AND (', 'C_PUBLIC', 5)).resolves.toEqual([]);
		await expect(store.search('checkout AND (', 'C_PUBLIC', 5)).resolves.toHaveLength(1);
		await expect(store.search('???', 'C_PUBLIC', 5)).resolves.toEqual([]);
	});

	test('filters inaccessible hits before LIMIT and refreshes visibility on upsert', async () => {
		const db = await openTestDatabase();
		const store = createDigestStore(db);

		await store.upsert(
			digest({ id: 'hidden', conversationId: 'hidden', requests: 'mango', replies: '' }),
		);
		await store.upsert(digest({ id: 'visible', conversationId: 'visible', replies: 'mango' }));
		await store.upsert(
			digest({
				id: 'hidden',
				conversationId: 'hidden',
				requests: 'mango',
				replies: '',
				channelVisibility: 'private',
			}),
		);

		const hits = await store.search('mango', 'C_OTHER', 1);

		expect(hits.map((hit) => hit.conversationId)).toEqual(['visible']);
		const hidden = await store.forConversation('hidden', 'C_OTHER');
		const sameChannel = await store.search('mango', 'C_PUBLIC', 5);

		expect(hidden).toEqual([]);
		expect(sameChannel).toHaveLength(2);
	});

	test('upsert is idempotent and keeps the index in sync', async () => {
		const db = await openTestDatabase();
		const store = createDigestStore(db);

		await store.upsert(digest({ replies: 'first reply mentions pineapple' }));
		await store.upsert(digest({ replies: 'second reply mentions mango' }));

		const stale = await store.search('pineapple', 'C_PUBLIC', 5);
		const updated = await store.search('mango', 'C_PUBLIC', 5);
		const rows = await store.forConversation('conv-1', 'C_PUBLIC');

		expect(stale).toEqual([]);
		expect(updated).toHaveLength(1);
		expect(rows).toHaveLength(1);
	});

	test('forConversation applies the same channel filter and orders by time', async () => {
		const db = await openTestDatabase();
		const store = createDigestStore(db);

		await store.upsert(
			digest({
				id: 'x:2',
				conversationId: 'x',
				channelId: 'C_SECRET',
				channelVisibility: 'private',
				createdAt: '2026-09-02T00:00:00.000Z',
				invokerUserIds: ['U_B', 'U_C'],
			}),
		);
		await store.upsert(
			digest({
				id: 'x:1',
				conversationId: 'x',
				channelId: 'C_SECRET',
				channelVisibility: 'private',
				createdAt: '2026-09-01T00:00:00.000Z',
			}),
		);

		const outOfScope = await store.forConversation('x', 'C_PUBLIC');

		expect(outOfScope).toEqual([]);

		const rows = await store.forConversation('x', 'C_SECRET');

		expect(rows.map((row) => row.id)).toEqual(['x:1', 'x:2']);
		expect(rows[1]?.invokerUserIds).toEqual(['U_B', 'U_C']);
	});

	test('invokerUserIds round-trips as a JSON array, including empty', async () => {
		const db = await openTestDatabase();
		const store = createDigestStore(db);

		await store.upsert(digest({ id: 'empty', conversationId: 'empty', invokerUserIds: [] }));
		await store.upsert(
			digest({ id: 'many', conversationId: 'many', invokerUserIds: ['U_B', 'U_C'] }),
		);

		const [empty] = await store.forConversation('empty', 'C_PUBLIC');
		const [many] = await store.forConversation('many', 'C_PUBLIC');

		expect(empty?.invokerUserIds).toEqual([]);
		expect(many?.invokerUserIds).toEqual(['U_B', 'U_C']);
	});

	test('deleteOlderThan removes old rows and their index entries', async () => {
		const db = await openTestDatabase();
		const store = createDigestStore(db);

		await store.upsert(digest({ id: 'old', createdAt: '2026-01-01T00:00:00.000Z' }));
		await store.upsert(
			digest({ id: 'new', conversationId: 'conv-2', createdAt: '2026-09-01T00:00:00.000Z' }),
		);

		const deleted = await store.deleteOlderThan(new Date('2026-06-01T00:00:00.000Z'));
		const remaining = await store.search('flaky', 'C_PUBLIC', 5);

		expect(deleted).toBe(1);
		expect(remaining.map((hit) => hit.conversationId)).toEqual(['conv-2']);
	});
});
