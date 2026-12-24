export type ThreadMessage = {
	user?: string;
	bot_id?: string;
	text?: string;
	team?: string;
	user_team?: string;
};

export type ThreadRepliesClient = {
	conversations: {
		replies(args: { channel: string; ts: string; limit: number; cursor?: string }): Promise<{
			messages?: ThreadMessage[];
			response_metadata?: { next_cursor?: string };
		}>;
	};
};

export const THREAD_CONTEXT_CHAR_CAP = 8_000;

export const THREAD_CONTEXT_PAGE_SIZE = 100;

// ponytail: Slack replies are oldest-first; we must walk to the last page for the 8 KiB tail. 20 pages = 2000 msgs. Hitting the cap still drops newer replies — upgrade: reverse-paginate if Slack exposes it.
export const THREAD_CONTEXT_MAX_PAGES = 20;

const OMITTED = '[omitted: sent by someone in another organization]';

// JSON leaves these two line separators unescaped.
function quoted(text: string): string {
	return JSON.stringify(text).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
}

/** A `U1: "text"` line, with the text cut so that the line fits in `cap`. */
function speakerLine(who: string, text: string, cap: number): string {
	const line = `${who}: ${quoted(text)}`;

	if (line.length <= cap) return line;
	const mark = ' [cut]';
	let kept = text.slice(0, cap);

	// Escapes make the quoted text longer than the text, by up to six times.
	while (kept && `${who}: ${quoted(kept)}${mark}`.length > cap) {
		kept = kept.slice(0, Math.floor(kept.length * 0.9));
	}

	return `${who}: ${quoted(kept)}${mark}`;
}

/**
 * One line per human message, oldest first: `U1: "text"`. The text is quoted
 * and its newlines escaped, so a message cannot add a line that looks like
 * another speaker. External senders keep their line but not their text: they
 * may not instruct Yappa directly, so they must not do it through the thread
 * (ADR 0022).
 */
export function formatThreadContext({
	messages,
	isExternal,
	cap = THREAD_CONTEXT_CHAR_CAP,
}: {
	messages: readonly ThreadMessage[];
	isExternal: (message: ThreadMessage) => boolean;
	cap?: number;
}): string {
	const lines: string[] = [];
	let length = 0;

	// Newest first, so the cap drops whole messages from the start of the thread.
	for (const message of messages.toReversed()) {
		if (message.bot_id) continue;
		const text = message.text?.trim();

		if (!text) continue;
		const who = message.user ?? 'unknown';
		const line = isExternal(message) ? `${who}: ${OMITTED}` : speakerLine(who, text, cap);

		if (length + line.length > cap) break;
		lines.push(line);
		length += line.length + 1;
	}

	return lines.toReversed().join('\n');
}

export async function loadThreadContext(
	client: ThreadRepliesClient,
	thread: { channelId: string; threadTs: string },
	isExternal: (message: ThreadMessage) => boolean,
): Promise<string | undefined> {
	const messages: ThreadMessage[] = [];
	let cursor: string | undefined;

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

		const result = await client.conversations.replies(request);

		messages.push(...(result.messages ?? []));
		const next = result.response_metadata?.next_cursor;

		if (!next) break;
		cursor = next;
	}

	const formatted = formatThreadContext({ messages, isExternal });

	return formatted.length > 0 ? formatted : undefined;
}
