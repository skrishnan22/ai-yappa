import * as v from 'valibot';
import { jsonValueSchema, type JsonObject, type JsonValue } from '../../json.ts';
import { ProviderUnavailableError, type ProviderId } from './types.ts';

/**
 * Deadline for one search request, body included. Exa `auto` and Parallel
 * `basic` are documented at about 1 s, so 10 s leaves room for tail latency.
 */
export const SEARCH_TIMEOUT_MS = 10_000;

/**
 * Deadline for one page-contents request, body included. Exa live-crawls
 * stale pages for up to 10 s (its default `livecrawlTimeout`); Parallel's
 * fast extract takes seconds per URL. 30 s leaves room for a slow crawl.
 */
export const FETCH_TIMEOUT_MS = 30_000;

const LONG_COOLDOWN_MS = 60 * 60 * 1000;

const TRANSIENT_COOLDOWN_MS = 5 * 60 * 1000;

/**
 * Kept short: one slow call should not sideline a healthy provider for long,
 * and a hung one costs at most one deadline per minute.
 */
const TIMEOUT_COOLDOWN_MS = 60 * 1000;

/**
 * POST JSON and distinguish provider unavailability from terminal request errors.
 * A missed deadline is unavailability; a caller abort is a terminal error.
 */
export async function postProviderJson({
	provider,
	url,
	apiKey,
	body,
	timeoutMs,
	signal,
	fetchImpl = fetch,
}: {
	provider: ProviderId;
	url: string;
	apiKey: string;
	body: JsonObject;
	timeoutMs: number;
	signal?: AbortSignal;
	fetchImpl?: typeof fetch;
}): Promise<JsonValue> {
	if (signal?.aborted) throw cancelledError(provider, signal);

	const controller = new AbortController();
	let timedOut = false;

	// Rejects on abort even if fetchImpl ignores the signal or a body read stalls.
	const aborted = new Promise<never>((_, reject) => {
		controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {
			once: true,
		});
	});

	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort(new Error(`${provider} timed out after ${timeoutMs} ms`));
	}, timeoutMs);

	const onCallerAbort = () => controller.abort(signal?.reason);

	signal?.addEventListener('abort', onCallerAbort, { once: true });

	try {
		return await Promise.race([
			sendRequest({ provider, url, apiKey, body, fetchImpl, signal: controller.signal }),
			aborted,
		]);
	} catch (error) {
		if (signal?.aborted) throw cancelledError(provider, signal);

		if (timedOut) {
			throw new ProviderUnavailableError(
				`${provider} timed out after ${timeoutMs} ms`,
				TIMEOUT_COOLDOWN_MS,
			);
		}

		throw error;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener('abort', onCallerAbort);
	}
}

async function sendRequest({
	provider,
	url,
	apiKey,
	body,
	fetchImpl,
	signal,
}: {
	provider: ProviderId;
	url: string;
	apiKey: string;
	body: JsonObject;
	fetchImpl: typeof fetch;
	signal: AbortSignal;
}): Promise<JsonValue> {
	let response: Response;
	let text: string;

	try {
		response = await fetchImpl(url, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				'x-api-key': apiKey,
			},
			body: JSON.stringify(body),
			signal,
		});

		// A connection dropped mid-body is a transport failure too.
		text = await response.text();
	} catch (error) {
		throw new ProviderUnavailableError(
			`${provider} transport failed: ${error instanceof Error ? error.message : 'network error'}`,
			TRANSIENT_COOLDOWN_MS,
		);
	}

	if (response.ok) {
		try {
			const parsed: unknown = JSON.parse(text);

			return v.parse(jsonValueSchema, parsed);
		} catch {
			throw new ProviderUnavailableError(
				`${provider} returned HTTP ${response.status} with non-JSON body`,
				TRANSIENT_COOLDOWN_MS,
			);
		}
	}

	const errorBody = text.trim().slice(0, 200);
	const message = `${provider} HTTP ${response.status}${errorBody ? `: ${errorBody}` : ''}`;
	const cooldownMs = responseCooldownMs(response);

	if (cooldownMs !== undefined) {
		throw new ProviderUnavailableError(message, cooldownMs);
	}

	throw new Error(message);
}

function cancelledError(provider: ProviderId, signal: AbortSignal): Error {
	return new Error(`${provider} request cancelled`, { cause: signal.reason });
}

function responseCooldownMs(response: Response): number | undefined {
	const { status } = response;

	const providerUnavailable =
		status === 401 || status === 402 || status === 408 || status === 429 || status >= 500;

	if (!providerUnavailable) return undefined;

	return (
		parseRetryAfterMs(response.headers.get('retry-after')) ??
		(status === 401 || status === 402 ? LONG_COOLDOWN_MS : TRANSIENT_COOLDOWN_MS)
	);
}

function parseRetryAfterMs(header: string | null): number | undefined {
	if (!header) return undefined;

	const seconds = Number(header);

	if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;

	const dateMs = Date.parse(header);

	if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now());

	return undefined;
}
