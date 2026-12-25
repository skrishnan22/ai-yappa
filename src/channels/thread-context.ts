export type ThreadMessage = {
	user?: string;
	bot_id?: string;
	text?: string;
};

type ThreadRepliesPage = {
	messages?: ThreadMessage[];
	response_metadata?: { next_cursor?: string };
};

export type ThreadRepliesClient = {
	conversations: {
		replies(args: {
			channel: string;
			ts: string;
			limit: number;
			cursor?: string;
		}): Promise<ThreadRepliesPage>;
	};
};

export const THREAD_CONTEXT_CHAR_CAP = 8_000;

export const THREAD_CONTEXT_PAGE_SIZE = 100;

// ponytail: Slack replies are oldest-first; we must walk to the last page for the 8 KiB tail. 20 pages = 2000 msgs. Hitting the cap still drops newer replies — upgrade: reverse-paginate if Slack exposes it.
export const THREAD_CONTEXT_MAX_PAGES = 20;

export const THREAD_CONTEXT_TRUNCATED_NOTE =
	'[Thread history cut short: newer replies could not be loaded.]';

function tailOf(text: string, cap: number): string {
	return text.length > cap ? text.slice(text.length - cap) : text;
}

/**
 * Human messages, oldest first, capped to the newest `cap` characters. When
 * `truncated` (newer replies failed to load), the root message stays first,
 * since it usually states the task, and a closing note says replies are missing.
 */
export function formatThreadContext(
	messages: ThreadMessage[],
	{ cap = THREAD_CONTEXT_CHAR_CAP, truncated = false }: { cap?: number; truncated?: boolean } = {},
): string {
	const lines: string[] = [];

	for (const message of messages) {
		if (message.bot_id !== undefined) continue;
		const text = message.text?.trim();

		if (!text) continue;
		const who = message.user !== undefined ? `<@${message.user}>` : 'unknown';
		lines.push(`${who}: ${text}`);
	}

	// What the root and the tail may use once the note and its newline are in.
	const budget = cap - THREAD_CONTEXT_TRUNCATED_NOTE.length - 1;
	const [root, ...rest] = lines;

	if (!truncated || !root || budget <= 0) return tailOf(lines.join('\n'), cap);

	const head = root.slice(0, budget);
	const room = budget - head.length - 1;
	const body = rest.length > 0 && room > 0 ? `${head}\n${tailOf(rest.join('\n'), room)}` : head;

	return `${body}\n${THREAD_CONTEXT_TRUNCATED_NOTE}`;
}

export async function loadThreadContext(
	client: ThreadRepliesClient,
	thread: { channelId: string; threadTs: string },
): Promise<string | undefined> {
	const messages: ThreadMessage[] = [];
	let cursor: string | undefined;
	let truncated = false;

	for (let page = 0; page < THREAD_CONTEXT_MAX_PAGES; page++) {
		const request =
			cursor === undefined
				? {
						channel: thread.channelId,
						ts: thread.threadTs,
						limit: THREAD_CONTEXT_PAGE_SIZE,
					}
				: {
						channel: thread.channelId,
						ts: thread.threadTs,
						limit: THREAD_CONTEXT_PAGE_SIZE,
						cursor,
					};

		let result: ThreadRepliesPage;

		try {
			result = await client.conversations.replies(request);
		} catch (error) {
			// Nothing loaded: the caller dispatches without context.
			if (page === 0) throw error;
			// A later page failed (usually the deadline): keep what arrived.
			truncated = true;
			break;
		}

		messages.push(...(result.messages ?? []));
		const next = result.response_metadata?.next_cursor;

		if (!next) break;
		cursor = next;
	}

	const formatted = formatThreadContext(messages, { truncated });

	return formatted.length > 0 ? formatted : undefined;
}
