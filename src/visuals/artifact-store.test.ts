import { expect, test, vi } from 'vitest';
import { memoryBucket } from '../testing/artifact-bucket.ts';
import { createArtifactStore, isArtifactId } from './artifact-store.ts';

test('stores a PNG under its conversation and reads it back only there', async () => {
	const bucket = memoryBucket();
	const store = createArtifactStore(bucket);
	const png = new Uint8Array([1, 2, 3]);

	const artifactId = await store.put({ conversationId: 'conv/1', png, title: 'Flow' });

	expect(isArtifactId(artifactId)).toBe(true);
	expect(bucket.keys()).toEqual([`artifacts/conv%2F1/${artifactId}.png`]);
	await expect(store.get({ conversationId: 'conv/1', artifactId })).resolves.toEqual({
		artifactId,
		png,
		title: 'Flow',
	});
	await expect(store.get({ conversationId: 'conv-2', artifactId })).resolves.toBeUndefined();
});

test.each(['../conv/1/x', 'art_123', 'art_ZZZZZZZZZZZZZZZZZZZZ'])(
	'refuses a malformed artifact id: %s',
	async (artifactId) => {
		const bucket = memoryBucket();

		await bucket.put(`artifacts/conv/${artifactId}.png`, new Uint8Array([1]), {
			httpMetadata: { contentType: 'image/png' },
			customMetadata: { title: 'leak' },
		});

		const get = vi.spyOn(bucket, 'get');
		const store = createArtifactStore(bucket);

		await expect(store.get({ conversationId: 'conv', artifactId })).resolves.toBeUndefined();
		expect(get).not.toHaveBeenCalled();
	},
);
