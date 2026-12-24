/**
 * Deploy-time Integration Catalog + credential resolution for open MCP mounts.
 *
 * Catalog rows are static and reviewed. Neither the model nor Slack input may
 * choose a server URL, secret name, headers, tools, or optional policy. Secrets stay
 * outside the fixed boot schema so an optional integration is not an
 * application-wide requirement (ADR 0017).
 */
import * as v from 'valibot';

const nonEmpty = v.pipe(v.string(), v.trim(), v.minLength(1));

const httpUrl = v.pipe(
	nonEmpty,
	// One check: valibot may still run later pipe steps after a failed `v.url()`,
	// so avoid a bare `new URL(...)` that throws out of `safeParse`.
	v.check((value) => {
		try {
			const protocol = new URL(value).protocol;

			return protocol === 'http:' || protocol === 'https:';
		} catch {
			return false;
		}
	}, 'url must be an absolute http(s) URL'),
);

const catalogEntrySchema = v.object({
	name: nonEmpty,
	url: httpUrl,
	authEnv: nonEmpty,
	authScheme: v.optional(v.picklist(['bearer', 'basic']), 'bearer'),
	/**
	 * The server tools to mount; the rest stay hidden from the model. Leave out
	 * tools that write. A name the server does not offer disables the whole
	 * server, so list only tools the credential is sure to have.
	 */
	tools: v.pipe(v.array(nonEmpty), v.minLength(1)),
	/**
	 * Who may use the server. `operators` (the default) is required for any
	 * server that can read data from other conversations (ADR 0027).
	 */
	audience: v.optional(v.picklist(['operators', 'members']), 'operators'),
	/** Defaults to true when omitted. */
	optional: v.optional(v.boolean(), true),
});

export type CatalogEntry = v.InferInput<typeof catalogEntrySchema>;

type ValidatedEntry = v.InferOutput<typeof catalogEntrySchema>;

/** Static, reviewed catalog. Adding a server is one row + one Worker secret. */
export const INTEGRATION_CATALOG: readonly CatalogEntry[] = [
	{
		name: 'cloudflare',
		url: 'https://mcp.cloudflare.com/mcp',
		authEnv: 'CLOUDFLARE_MCP_API_TOKEN',
		// Not `execute`: it runs any API call, writes included, and has no
		// read-only mode.
		tools: ['search', 'docs'],
		optional: true,
	},
	{
		name: 'honeycomb',
		url: 'https://mcp.honeycomb.io/mcp',
		authEnv: 'HONEYCOMB_MCP_API_TOKEN',
		// Read tools that need no scope beyond the ones every connection gets.
		tools: [
			'get_workspace_context',
			'get_environment',
			'get_dataset',
			'get_dataset_columns',
			'find_columns',
			'find_queries',
			'run_query',
			'get_query_results',
			'run_bubbleup',
			'get_trace',
			'list_spans',
			'get_span_details',
		],
		optional: true,
	},
	{
		name: 'langfuse',
		url: 'https://us.cloud.langfuse.com/api/public/mcp',
		authEnv: 'LANGFUSE_MCP_BASIC_AUTH',
		authScheme: 'basic',
		tools: [
			'getHealth',
			'listObservations',
			'getObservation',
			'getObservationFieldSchema',
			'getObservationFilterSchema',
			'getObservationFilterValues',
			'queryMetrics',
			'getMetricsSchema',
			'listScores',
			'getScore',
		],
		optional: true,
	},
];

export type ResolvedMcpDefinition = {
	name: string;
	url: string;
	optional: boolean;
	tools: string[];
	authorization: { kind: 'bearer'; value: string } | { kind: 'basic'; value: string };
};

export type ResolveCatalogResult = {
	connections: ResolvedMcpDefinition[];
	/** Credential-free warnings for skipped optional entries. */
	warnings: string[];
};

/** Servers only a deployment operator's request may use. */
export function operatorServers(catalog: readonly CatalogEntry[]): string[] {
	return catalog.flatMap((entry) => (entry.audience === 'members' ? [] : [entry.name]));
}

export type EnvMap = {
	readonly [key: string]: string | undefined;
};

function validateEntry(entry: CatalogEntry, index: number): ValidatedEntry {
	const result = v.safeParse(catalogEntrySchema, entry);

	if (result.success) return result.output;

	const detail = result.issues
		.map((issue) => {
			const key = issue.path?.[0]?.key;

			return v.is(v.string(), key) ? key : 'entry';
		})
		.filter((value, i, all) => all.indexOf(value) === i)
		.join(', ');

	// Field names only — never echo received values (could be mistaken for secrets).
	throw new Error(`[mcp-catalog] entry[${index}]: invalid ${detail || 'entry'}`);
}

/**
 * Resolve catalog rows against an injected environment map, leaving out
 * operator-only rows unless `operator` is true.
 * Returns only resolved MCP definitions; never returns or logs secret values.
 */
export function resolveIntegrationCatalog(
	catalog: readonly CatalogEntry[],
	env: EnvMap,
	{ operator }: { operator: boolean },
): ResolveCatalogResult {
	const connections: ResolvedMcpDefinition[] = [];
	const warnings: string[] = [];

	for (let i = 0; i < catalog.length; i++) {
		const rawEntry = catalog[i];

		if (rawEntry === undefined) {
			throw new Error(`[mcp-catalog] entry[${i}]: missing entry`);
		}

		const entry = validateEntry(rawEntry, i);

		if (entry.audience === 'operators' && !operator) continue;
		const raw = env[entry.authEnv];
		const secret = v.is(v.string(), raw) ? raw.trim() : '';

		if (!secret) {
			if (entry.optional) {
				warnings.push(
					`[mcp-catalog] skipping optional MCP "${entry.name}": missing ${entry.authEnv}`,
				);
				continue;
			}

			throw new Error(`[mcp-catalog] required MCP "${entry.name}" missing secret ${entry.authEnv}`);
		}

		connections.push({
			name: entry.name,
			url: entry.url,
			optional: entry.optional,
			tools: entry.tools,
			authorization: { kind: entry.authScheme, value: secret },
		});
	}

	return { connections, warnings };
}
