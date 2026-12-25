import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { JsonValue } from '../json.ts';
import type { ProxyHandler } from '../proxy/ops.ts';
import { PUSH_TIMEOUT_MS, type CheckpointExec } from '../proxy/checkpoint.ts';
import type { ProxyOp } from '../proxy/policy.ts';
import {
	githubTools,
	liveOwner,
	performCreateWorkingBranch,
	performOpenPullRequest,
	performReadIssue,
	type OwnerProxyCtx,
} from './github-tools.ts';

function refuse(): ProxyHandler {
	return async () => {
		throw new Error('handler not stubbed');
	};
}

function baseHandlers(
	overrides?: Partial<Record<ProxyOp, ProxyHandler>>,
): Record<ProxyOp, ProxyHandler> {
	return {
		readIssue: refuse(),
		readRepoMetadata: refuse(),
		readRef: refuse(),
		createBranch: refuse(),
		createPullRequest: refuse(),
		vendPushToken: refuse(),
		...overrides,
	};
}

function ctx(handlers: Record<ProxyOp, ProxyHandler>): OwnerProxyCtx {
	return {
		conversationId: 'c1',
		submissionId: 'active',
		submissionType: 'code-change',
		repo: 'https://github.com/skrishnan22/codevil.git',
		now: 1_000_000,
		handlers,
		audit: { append: () => {} },
	};
}

describe('trusted GitHub operations', () => {
	test('passes the canonical context repo while operation params contain no repo', async () => {
		const seen: Array<{ op: ProxyOp; repo: string; params: JsonValue }> = [];

		const owner = ctx(
			baseHandlers({
				readIssue: async ({ context, params }) => {
					seen.push({ op: 'readIssue', repo: context.repo, params });

					return {
						number: 3,
						title: 'Bug',
						state: 'open',
						htmlUrl: 'https://github.com/skrishnan22/codevil/issues/3',
						body: 'x',
					};
				},
				createBranch: async ({ context, params }) => {
					seen.push({ op: 'createBranch', repo: context.repo, params });

					return { ref: 'refs/heads/agent/c1', sha: 'abc' };
				},
				createPullRequest: async ({ context, params }) => {
					seen.push({ op: 'createPullRequest', repo: context.repo, params });

					return {
						number: 9,
						htmlUrl: 'https://github.com/skrishnan22/codevil/pull/9',
						head: 'agent/c1',
						base: 'main',
					};
				},
			}),
		);

		await performReadIssue(owner, { number: 3 });
		await performCreateWorkingBranch(owner, { fromSha: 'abc' });
		await performOpenPullRequest(owner, { title: 'Fix', body: 'n', base: 'main' });

		expect(seen).toEqual([
			{ op: 'readIssue', repo: 'skrishnan22/codevil', params: { number: 3 } },
			{
				op: 'createBranch',
				repo: 'skrishnan22/codevil',
				params: { name: 'agent/c1', fromSha: 'abc' },
			},
			{
				op: 'createPullRequest',
				repo: 'skrishnan22/codevil',
				params: { head: 'agent/c1', base: 'main', title: 'Fix', body: 'n' },
			},
		]);
	});

	test('keeps normal mapped outputs free of handler-only fields', async () => {
		const issue = await performReadIssue(
			ctx(
				baseHandlers({
					readIssue: async () => ({
						number: 3,
						title: 'Bug',
						state: 'open',
						htmlUrl: 'https://github.com/skrishnan22/codevil/issues/3',
						body: 'x',
						token: 'ghs_hidden',
					}),
				}),
			),
			{ number: 3 },
		);

		expect(issue).toEqual({
			number: 3,
			title: 'Bug',
			state: 'open',
			htmlUrl: 'https://github.com/skrishnan22/codevil/issues/3',
			body: 'x',
		});
		expect(issue).not.toHaveProperty('token');
	});
});

describe('githubTools schemas', () => {
	test('expose only operation-specific model inputs', () => {
		const tools = githubTools({
			conversationId: 'c1',
			repo: 'skrishnan22/codevil',
			audit: { append: () => {} },
		});

		const keysByName = Object.fromEntries(
			tools.map((tool) => {
				const entries = tool.input?.entries;

				return [tool.name, entries === undefined ? [] : Object.keys(entries).toSorted()];
			}),
		);

		expect(keysByName).toEqual({
			read_github_issue: ['number'],
			read_github_repo: [],
			create_working_branch: ['fromSha'],
			open_pull_request: ['base', 'body', 'title'],
			checkpoint_working_branch: ['expectedSha'],
		});

		for (const keys of Object.values(keysByName)) {
			expect(keys).not.toEqual(
				expect.arrayContaining(['repo', 'head', 'token', 'permissions', 'url', 'headers']),
			);
		}
	});
});

describe('liveOwner', () => {
	afterEach(() => vi.unstubAllEnvs());

	test('returns a safe error when GitHub App configuration is missing', () => {
		vi.stubEnv('GITHUB_APP_ID', '');
		vi.stubEnv('GITHUB_APP_PRIVATE_KEY', '');
		vi.stubEnv('GITHUB_APP_INSTALLATION_ID', '');

		const ready = liveOwner({
			conversationId: 'c1',
			repo: 'skrishnan22/codevil',
			audit: { append: () => {} },
		});

		expect(ready).toEqual({
			ok: false,
			error: 'GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, and GITHUB_APP_INSTALLATION_ID are required.',
		});
	});

	test('initializes and reuses GitHub handlers using only GitHub App configuration', () => {
		vi.stubEnv('GITHUB_APP_ID', '1');
		vi.stubEnv(
			'GITHUB_APP_PRIVATE_KEY',
			generateKeyPairSync('rsa', { modulusLength: 2048 })
				.privateKey.export({ type: 'pkcs1', format: 'pem' })
				.toString(),
		);
		vi.stubEnv('GITHUB_APP_INSTALLATION_ID', '2');

		const audit = { append: () => {} };
		const first = liveOwner({ conversationId: 'c1', repo: 'skrishnan22/codevil', audit });
		const second = liveOwner({ conversationId: 'c1', repo: 'skrishnan22/codevil', audit });
		expect(first.ok).toBe(true);
		expect(second.ok).toBe(true);

		if (!first.ok || !second.ok) return;
		expect(first.port).toBe(second.port);
		expect(first.ctx.handlers).toBe(second.ctx.handlers);
		expect(first.ctx.audit).toBe(audit);
		expect(first.ctx.repo).toBe('skrishnan22/codevil');
	});
});

describe('checkpoint_working_branch', () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
	});

	test('gives the sandbox the push timeout so it can stop git', async () => {
		vi.stubEnv('GITHUB_APP_ID', '1');
		vi.stubEnv(
			'GITHUB_APP_PRIVATE_KEY',
			generateKeyPairSync('rsa', { modulusLength: 2048 })
				.privateKey.export({ type: 'pkcs1', format: 'pem' })
				.toString(),
		);
		vi.stubEnv('GITHUB_APP_INSTALLATION_ID', '2');
		vi.stubGlobal('fetch', async (_url: string, init: RequestInit) =>
			init.method === 'DELETE'
				? new Response(null, { status: 204 })
				: Response.json({
						token: 'ghs_x',
						expires_at: '2099-01-01T00:00:00Z',
						ref: 'refs/heads/agent/c1',
						object: { sha: 'abc' },
					}),
		);

		const exec = vi.fn<CheckpointExec>(async () => ({ stdout: 'abc\n', stderr: '', exitCode: 0 }));

		const checkpoint = githubTools({
			conversationId: 'c1',
			repo: 'skrishnan22/codevil',
			audit: { append: () => {} },
		}).find((tool) => tool.name === 'checkpoint_working_branch');

		const input = { data: { expectedSha: 'abc' }, harness: { sandbox: { exec } } };

		// SAFETY: the checkpoint tool reads only `data` and `harness.sandbox.exec`.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion
		await checkpoint?.run(input as never);

		expect(exec).toHaveBeenLastCalledWith(expect.stringContaining('git push'), {
			env: expect.any(Object),
			timeoutMs: PUSH_TIMEOUT_MS,
			signal: expect.any(AbortSignal),
		});
	});
});
