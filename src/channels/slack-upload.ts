/**
 * Owner-chosen image uploads into the bound thread (ADR 0025, decision 7):
 * `files.getUploadURLExternal`, POST the bytes, then one
 * `files.completeUploadExternal` that shares every uploaded image as a thread
 * reply, in the order given. An image that fails to upload is left out and
 * listed in `failed`; if none uploads, the call throws.
 */
import type { SlackBotClient } from './slack-reply.ts';

export type ThreadImage = {
	filename: string;
	title: string;
	altText: string;
	png: Uint8Array;
};

export type UploadedImages = {
	fileIds: string[];
	/** `position` is 1-based in `images`; titles can repeat. */
	failed: { position: number; title: string; reason: string }[];
};

/**
 * `completeUploadExternal` can be called only once per upload, so a failed
 * completion starts new uploads instead of retrying it.
 */
const COMPLETION_ATTEMPTS = 2;

/**
 * Images uploaded at once. A Worker invocation has six connections that can
 * wait on a response, and the run card shares them, so this stays below six.
 * `files.getUploadURLExternal` (Tier 4) easily allows a burst this small.
 */
export const UPLOAD_CONCURRENCY = 4;

export async function uploadThreadImages({
	client,
	channelId,
	threadTs,
	images,
}: {
	client: Pick<SlackBotClient, 'files'>;
	channelId: string;
	threadTs: string;
	images: readonly ThreadImage[];
}): Promise<UploadedImages> {
	let lastError: unknown;

	for (let attempt = 0; attempt < COMPLETION_ATTEMPTS; attempt++) {
		const { files, failed, firstError } = await uploadAll({ client, images });
		const [first, ...rest] = files;

		if (!first) {
			if (failed.length > 0) throw firstError;

			return { fileIds: [], failed };
		}

		try {
			await client.files.completeUploadExternal({
				files: [first, ...rest],
				channel_id: channelId,
				thread_ts: threadTs,
			});

			return { fileIds: files.map((file) => file.id), failed };
		} catch (error) {
			lastError = error;
		}
	}

	throw lastError;
}

/**
 * Uploads with bounded concurrency and waits for every image to settle, so
 * nothing is still uploading after the caller moves on. Results keep the order
 * of `images`, whatever order the uploads finish in.
 */
async function uploadAll({
	client,
	images,
}: {
	client: Pick<SlackBotClient, 'files'>;
	images: readonly ThreadImage[];
}) {
	const results: (
		| { id: string; title: string }
		| { position: number; title: string; error: unknown }
	)[] = [];

	// Every lane pulls from this one iterator, so each image is uploaded once.
	const queue = images.entries();

	async function lane(): Promise<void> {
		for (const [index, image] of queue) {
			try {
				results[index] = { id: await uploadBytes({ client, image }), title: image.title };
			} catch (error) {
				results[index] = { position: index + 1, title: image.title, error };
			}
		}
	}

	await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, images.length) }, lane));

	const errors = results.flatMap((result) => ('error' in result ? [result] : []));

	return {
		files: results.flatMap((result) => ('id' in result ? [result] : [])),
		failed: errors.map(({ position, title, error }) => ({
			position,
			title,
			reason: error instanceof Error ? error.message : String(error),
		})),
		firstError: errors[0]?.error,
	};
}

async function uploadBytes({
	client,
	image,
}: {
	client: Pick<SlackBotClient, 'files'>;
	image: ThreadImage;
}): Promise<string> {
	// Slack expects alt_txt; the SDK currently declares it as alt_text.
	const request = {
		filename: image.filename,
		length: image.png.byteLength,
		alt_txt: image.altText,
	};

	const target = await client.files.getUploadURLExternal(request);

	if (!target.upload_url || !target.file_id) {
		throw new Error('Slack did not return an upload URL.');
	}

	const response = await fetch(target.upload_url, {
		method: 'POST',
		headers: { 'Content-Type': 'application/octet-stream' },
		body: image.png,
	});

	// Only the status matters. An unread body would hold its connection open.
	// A failed cancel is cleanup only: it must not fail an accepted upload or
	// hide the HTTP status below.
	await response.body?.cancel().catch(() => undefined);

	if (!response.ok) {
		throw new Error(`Slack rejected the image upload (HTTP ${response.status}).`);
	}

	return target.file_id;
}
