import { afterEach, expect, test, vi } from 'vitest';
import type { SlackBotClient } from './slack-reply.ts';
import { uploadThreadImages, type ThreadImage } from './slack-upload.ts';

const image: ThreadImage = {
	filename: 'art_1.png',
	title: 'Flow',
	altText: 'A flow diagram.',
	png: new Uint8Array([1, 2, 3]),
};

afterEach(() => vi.unstubAllGlobals());

function fakeFiles({ failCompletions }: { failCompletions: number }) {
	let uploads = 0;
	let failures = failCompletions;

	return {
		getUploadURLExternal: vi.fn<SlackBotClient['files']['getUploadURLExternal']>(async () => {
			uploads++;

			return {
				ok: true,
				upload_url: `https://files.example/upload/${uploads}`,
				file_id: `F${uploads}`,
			};
		}),
		completeUploadExternal: vi.fn<SlackBotClient['files']['completeUploadExternal']>(async () => {
			if (failures > 0) {
				failures--;
				throw new Error('An API error occurred: internal_error');
			}

			return { ok: true };
		}),
	};
}

test('uploads every image and shares them in the thread with one completion', async () => {
	const posted: string[] = [];
	vi.stubGlobal('fetch', async (url: string) => {
		posted.push(url);

		return new Response('OK');
	});
	const files = fakeFiles({ failCompletions: 0 });

	try {
		const result = await uploadThreadImages({
			client: { files },
			channelId: 'C1',
			threadTs: '1.2',
			images: [image, { ...image, filename: 'art_2.png', title: 'Chart' }],
		});

		expect(result).toEqual({ fileIds: ['F1', 'F2'], failed: [] });
		expect(posted).toEqual(['https://files.example/upload/1', 'https://files.example/upload/2']);
		expect(files.getUploadURLExternal).toHaveBeenCalledWith({
			filename: 'art_1.png',
			length: 3,
			alt_txt: 'A flow diagram.',
		});
		expect(files.completeUploadExternal).toHaveBeenCalledOnce();
		expect(files.completeUploadExternal).toHaveBeenCalledWith({
			files: [
				{ id: 'F1', title: 'Flow' },
				{ id: 'F2', title: 'Chart' },
			],
			channel_id: 'C1',
			thread_ts: '1.2',
		});
	} finally {
		vi.unstubAllGlobals();
	}
});

test('a failed completion starts a fresh upload instead of completing the same file twice', async () => {
	vi.stubGlobal('fetch', async () => new Response('OK'));
	const files = fakeFiles({ failCompletions: 1 });

	try {
		const result = await uploadThreadImages({
			client: { files },
			channelId: 'C1',
			threadTs: '1.2',
			images: [image],
		});

		expect(result).toEqual({ fileIds: ['F2'], failed: [] });
		expect(files.completeUploadExternal.mock.calls.map(([args]) => args.files)).toEqual([
			[{ id: 'F1', title: 'Flow' }],
			[{ id: 'F2', title: 'Flow' }],
		]);
	} finally {
		vi.unstubAllGlobals();
	}
});

const numbered = (count: number): ThreadImage[] =>
	Array.from({ length: count }, (_, index) => ({
		...image,
		filename: `${index + 1}.png`,
		title: `Image ${index + 1}`,
	}));

/** Names each file after its image, and holds every byte upload until released. */
function heldUploads() {
	const held = new Map<string, (response: Response) => void>();
	vi.stubGlobal(
		'fetch',
		(url: string) => new Promise<Response>((resolve) => held.set(url, resolve)),
	);

	const files = {
		getUploadURLExternal: vi.fn<SlackBotClient['files']['getUploadURLExternal']>(
			async ({ filename }) => ({
				ok: true,
				upload_url: filename,
				file_id: filename.replace('.png', ''),
			}),
		),
		completeUploadExternal: vi.fn<SlackBotClient['files']['completeUploadExternal']>(async () => ({
			ok: true,
		})),
	};

	const finish = (name: string, status = 200) => {
		held.get(name)?.(new Response('', { status }));
		held.delete(name);
	};

	return { files, held, finish };
}

test('uploads at most four images at once and posts them in the order given', async () => {
	const { files, held, finish } = heldUploads();

	const result = uploadThreadImages({
		client: { files },
		channelId: 'C1',
		threadTs: '1.2',
		images: numbered(5),
	});

	await vi.waitFor(() => expect(held.size).toBe(4));
	expect(files.getUploadURLExternal).toHaveBeenCalledTimes(4);

	finish('4.png');
	await vi.waitFor(() => expect(held.has('5.png')).toBe(true));

	for (const name of ['5.png', '3.png', '2.png', '1.png']) finish(name);

	await expect(result).resolves.toEqual({ fileIds: ['1', '2', '3', '4', '5'], failed: [] });
	expect(files.completeUploadExternal).toHaveBeenCalledOnce();
	expect(files.completeUploadExternal.mock.calls[0]?.[0].files).toEqual(
		numbered(5).map(({ title }, index) => ({ id: String(index + 1), title })),
	);
});

test('one failed image is named and the others are still posted', async () => {
	const { files, held, finish } = heldUploads();

	const result = uploadThreadImages({
		client: { files },
		channelId: 'C1',
		threadTs: '1.2',
		images: numbered(3),
	});

	await vi.waitFor(() => expect(held.size).toBe(3));
	finish('2.png', 500);
	finish('1.png');
	finish('3.png');

	await expect(result).resolves.toEqual({
		fileIds: ['1', '3'],
		failed: [{ title: 'Image 2', reason: 'Slack rejected the image upload (HTTP 500).' }],
	});
	expect(files.completeUploadExternal).toHaveBeenCalledOnce();
});

test('throws without a completion when no image uploads', async () => {
	const { files, held, finish } = heldUploads();

	const result = uploadThreadImages({
		client: { files },
		channelId: 'C1',
		threadTs: '1.2',
		images: numbered(2),
	});

	await vi.waitFor(() => expect(held.size).toBe(2));
	finish('1.png', 500);
	finish('2.png', 500);

	await expect(result).rejects.toThrow('HTTP 500');
	expect(files.completeUploadExternal).not.toHaveBeenCalled();
});
