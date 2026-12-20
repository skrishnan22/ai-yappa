import { afterEach, expect, test, vi } from 'vitest';
import { pageScreenshot } from './browse.ts';

const { close, screenshot } = vi.hoisted(() => ({
	close: vi.fn<() => Promise<void>>(async () => {}),
	screenshot: vi.fn<() => Promise<Uint8Array>>(async () => new Uint8Array([3])),
}));

// oxlint-disable-next-line anti-slop/no-module-mocking -- Browser Run is an external service; each page represents a distinct capture.
vi.mock('@cloudflare/puppeteer', () => ({
	launch: async () => ({
		newPage: async () => ({
			setViewport: async () => {},
			goto: async () => {},
			screenshot,
		}),
		close,
	}),
}));

afterEach(() => vi.clearAllMocks());

test('closes the browser when screenshot capture fails', async () => {
	screenshot.mockRejectedValueOnce(new Error('Capture failed'));

	await expect(
		pageScreenshot({ fetch, quickAction: async () => new Response() }, 'https://example.com'),
	).rejects.toThrow('Capture failed');

	expect(close).toHaveBeenCalledOnce();
});
