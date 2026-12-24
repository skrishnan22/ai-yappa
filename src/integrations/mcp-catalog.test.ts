import { describe, expect, test } from 'vitest';
import {
	INTEGRATION_CATALOG,
	resolveIntegrationCatalog,
	type CatalogEntry,
} from './mcp-catalog.ts';

const cloudflare: CatalogEntry = {
	name: 'cloudflare',
	url: 'https://mcp.cloudflare.com/mcp',
	authEnv: 'CLOUDFLARE_MCP_API_TOKEN',
	tools: ['docs'],
	optional: true,
};

const requiredLinear: CatalogEntry = {
	name: 'linear',
	url: 'https://mcp.linear.app/mcp',
	authEnv: 'LINEAR_API_KEY',
	tools: ['list_issues'],
	optional: false,
};

const langfuse: CatalogEntry = {
	name: 'langfuse',
	url: 'https://us.cloud.langfuse.com/api/public/mcp',
	authEnv: 'LANGFUSE_MCP_BASIC_AUTH',
	authScheme: 'basic',
	tools: ['getHealth', 'listObservations'],
	optional: true,
};

const OPERATOR = { operator: true };

describe('resolveIntegrationCatalog', () => {
	test('resolves a present secret to static name, URL, optional policy, and Bearer auth', () => {
		const token = 'cf-token-value-for-test';

		const result = resolveIntegrationCatalog(
			[cloudflare],
			{
				CLOUDFLARE_MCP_API_TOKEN: token,
			},
			OPERATOR,
		);

		expect(result.warnings).toEqual([]);
		expect(result.connections).toEqual([
			{
				name: 'cloudflare',
				url: 'https://mcp.cloudflare.com/mcp',
				optional: true,
				tools: ['docs'],
				authorization: { kind: 'bearer', value: token },
			},
		]);
	});

	test('resolves Basic auth and preserves a tool allowlist', () => {
		const result = resolveIntegrationCatalog(
			[langfuse],
			{
				LANGFUSE_MCP_BASIC_AUTH: 'encoded-project-credentials',
			},
			OPERATOR,
		);

		expect(result.warnings).toEqual([]);
		expect(result.connections).toEqual([
			{
				name: 'langfuse',
				url: 'https://us.cloud.langfuse.com/api/public/mcp',
				optional: true,
				authorization: { kind: 'basic', value: 'encoded-project-credentials' },
				tools: ['getHealth', 'listObservations'],
			},
		]);
	});

	test('mounts only member rows for a request no operator sent', () => {
		const result = resolveIntegrationCatalog(
			[langfuse, { ...requiredLinear, audience: 'members' }],
			{ LANGFUSE_MCP_BASIC_AUTH: 'x', LINEAR_API_KEY: 'lin-ok' },
			{ operator: false },
		);

		expect(result.connections.map((connection) => connection.name)).toEqual(['linear']);
		expect(result.warnings).toEqual([]);
	});

	test('defaults omitted optional to true', () => {
		const entry: CatalogEntry = {
			name: 'notion',
			url: 'https://mcp.notion.com/mcp',
			authEnv: 'NOTION_TOKEN',
			tools: ['search'],
		};

		const result = resolveIntegrationCatalog([entry], { NOTION_TOKEN: 'n-secret' }, OPERATOR);
		expect(result.connections[0]?.optional).toBe(true);
	});

	test('missing optional secret omits only that connection and emits a credential-free warning', () => {
		const result = resolveIntegrationCatalog(
			[cloudflare, requiredLinear],
			{
				LINEAR_API_KEY: 'lin-ok',
				// CLOUDFLARE_MCP_API_TOKEN intentionally absent
			},
			OPERATOR,
		);

		expect(result.connections).toEqual([
			{
				name: 'linear',
				url: 'https://mcp.linear.app/mcp',
				optional: false,
				tools: ['list_issues'],
				authorization: { kind: 'bearer', value: 'lin-ok' },
			},
		]);
		expect(result.warnings).toEqual([
			'[mcp-catalog] skipping optional MCP "cloudflare": missing CLOUDFLARE_MCP_API_TOKEN',
		]);
	});

	test.each(['', '   ', undefined])(
		'missing required secret (%j) fails and names the env key',
		(secret) => {
			expect(() =>
				resolveIntegrationCatalog(
					[requiredLinear],
					{
						LINEAR_API_KEY: secret,
					},
					OPERATOR,
				),
			).toThrow('[mcp-catalog] required MCP "linear" missing secret LINEAR_API_KEY');
		},
	);

	test('rejects empty or invalid catalog fields without exposing secrets', () => {
		const secret = 'leak-me-please';

		const cases: CatalogEntry[] = [
			{ name: '', url: 'https://mcp.example.com/mcp', authEnv: 'T', tools: ['x'] },
			{ name: 'x', url: '', authEnv: 'T', tools: ['x'] },
			{ name: 'x', url: 'not-a-url', authEnv: 'T', tools: ['x'] },
			{ name: 'x', url: 'https://mcp.example.com/mcp', authEnv: '', tools: ['x'] },
			{ name: 'x', url: 'https://mcp.example.com/mcp', authEnv: 'T', tools: [] },
		];

		for (const entry of cases) {
			let thrown: unknown;

			try {
				resolveIntegrationCatalog([entry], { T: secret }, OPERATOR);
			} catch (error) {
				thrown = error;
			}

			expect(thrown).toBeInstanceOf(Error);

			if (!(thrown instanceof Error)) throw new Error('expected Error');
			expect(thrown.message).toMatch(/\[mcp-catalog\]/);
			expect(thrown.message).not.toContain(secret);
		}
	});
});

describe('INTEGRATION_CATALOG', () => {
	test('mounts no tool that can change something', () => {
		const tools = INTEGRATION_CATALOG.flatMap((entry) => entry.tools);

		const writes = tools.filter((name) =>
			/^(create|update|delete|upsert|put|submit)|execute|invoke|canvas|investigation|feedback/i.test(
				name,
			),
		);

		expect(writes).toEqual([]);
	});
});
