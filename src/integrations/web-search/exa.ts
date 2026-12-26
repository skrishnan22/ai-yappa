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

const SEARCH_URL = 'https://api.exa.ai/search';

const CONTENTS_URL = 'https://api.exa.ai/contents';

export function createExaProvider(args: {
	apiKey: string;
	fetchImpl?: typeof fetch;
}): WebSearchProvider {
	const { apiKey, fetchImpl } = args;

	return {
		id: 'exa',
		async search(input: SearchInput, { signal }: RequestOptions = {}): Promise<SearchResult> {
			const body: JsonObject = {
				query: input.query,
				numResults: input.maxResults,
				type: 'auto',
				contents: { highlights: true },
			};

			const searchResults = await postProviderJson({
				provider: 'exa',
				url: SEARCH_URL,
				apiKey,
				fetchImpl,
				body,
				timeoutMs: SEARCH_TIMEOUT_MS,
				signal,
			});

			return {
				provider: 'exa',
				searchResults,
			};
		},
		async fetch(input: FetchInput, { signal }: RequestOptions = {}): Promise<FetchResult> {
			const body: JsonObject = {
				urls: input.urls,
				text: { maxCharacters: MAX_FETCH_CHARACTERS_PER_URL },
			};

			const fetchResults = await postProviderJson({
				provider: 'exa',
				url: CONTENTS_URL,
				apiKey,
				fetchImpl,
				body,
				timeoutMs: FETCH_TIMEOUT_MS,
				signal,
			});

			return {
				provider: 'exa',
				fetchResults,
			};
		},
	};
}
