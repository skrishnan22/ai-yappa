import type { JsonObject } from '../../json.ts';
import { FETCH_TIMEOUT_MS, postProviderJson, SEARCH_TIMEOUT_MS } from './client.ts';
import {
	MAX_FETCH_CHARACTERS_PER_URL,
	type FetchInput,
	type FetchResult,
	type RequestOptions,
	type SearchInput,
	type SearchResult,
	type WebSearchProvider,
} from './types.ts';

const SEARCH_URL = 'https://api.parallel.ai/v1/search';

const EXTRACT_URL = 'https://api.parallel.ai/v1/extract';

export function createParallelProvider(args: {
	apiKey: string;
	fetchImpl?: typeof fetch;
}): WebSearchProvider {
	const { apiKey, fetchImpl } = args;

	return {
		id: 'parallel',
		async search(input: SearchInput, { signal }: RequestOptions = {}): Promise<SearchResult> {
			const body: JsonObject = {
				objective: input.query,
				search_queries: [input.query],
				mode: 'basic',
				advanced_settings: { max_results: input.maxResults },
			};

			const searchResults = await postProviderJson({
				provider: 'parallel',
				url: SEARCH_URL,
				apiKey,
				fetchImpl,
				body,
				timeoutMs: SEARCH_TIMEOUT_MS,
				signal,
			});

			return {
				provider: 'parallel',
				searchResults,
			};
		},
		async fetch(input: FetchInput, { signal }: RequestOptions = {}): Promise<FetchResult> {
			const body: JsonObject = {
				urls: input.urls,
				advanced_settings: {
					full_content: { max_chars_per_result: MAX_FETCH_CHARACTERS_PER_URL },
				},
			};

			const fetchResults = await postProviderJson({
				provider: 'parallel',
				url: EXTRACT_URL,
				apiKey,
				fetchImpl,
				body,
				timeoutMs: FETCH_TIMEOUT_MS,
				signal,
			});

			return {
				provider: 'parallel',
				fetchResults,
			};
		},
	};
}
