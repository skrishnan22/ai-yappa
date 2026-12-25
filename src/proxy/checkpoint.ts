import { executeProxy, type AuditSink, type OperationContext, type ProxyHandler } from './ops.ts';
import { assertOpAllowed, canonicalRepo, type ProxyOp } from './policy.ts';
import { errorMessage, parsedOutput, type JsonValue } from '../json.ts';
import * as v from 'valibot';

export type ExecEnv = {
	GIT_CONFIG_COUNT?: string;
	GIT_CONFIG_KEY_0?: string;
	GIT_CONFIG_VALUE_0?: string;
	GIT_CONFIG_KEY_1?: string;
	GIT_CONFIG_VALUE_1?: string;
	GIT_TERMINAL_PROMPT?: string;
};

export type GitEnv = {
	GIT_CONFIG_COUNT: string;
	GIT_CONFIG_KEY_0: string;
	GIT_CONFIG_VALUE_0: string;
	GIT_CONFIG_KEY_1: string;
	GIT_CONFIG_VALUE_1: string;
	GIT_TERMINAL_PROMPT: string;
};

// A first push of a large branch can take minutes; past this it is stuck.
export const PUSH_TIMEOUT_MS = 5 * 60 * 1000;

// The sandbox enforces PUSH_TIMEOUT_MS and reports it. This extra margin passes
// before we stop waiting on a sandbox call that never answers at all.
export const PUSH_TIMEOUT_GRACE_MS = 30 * 1000;

// What the sandbox returns for a command it killed at its timeout.
const TIMEOUT_EXIT_CODE = 124;

export type CheckpointExec = (
	command: string,
	options: { env: ExecEnv; timeoutMs?: number; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

export function workingBranchName(conversationId: string): string {
	const slug = conversationId.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');

	return `agent/${slug.length > 0 ? slug : 'thread'}`;
}

type CheckpointResult = {
	branch: string;
	sha: string;
	htmlUrl: string;
};

export async function checkpointWorkingBranch(args: {
	context: OperationContext;
	expectedSha: string;
	now: number;
	handlers: Record<ProxyOp, ProxyHandler>;
	audit: AuditSink;
	exec: CheckpointExec;
	revoke: (token: string) => Promise<void>;
}): Promise<CheckpointResult> {
	const repo = canonicalRepo(args.context.repo);
	const context = { ...args.context, repo };
	const branch = workingBranchName(context.conversationId);
	assertOpAllowed({ submissionType: context.submissionType, op: 'vendPushToken' });
	const localSha = await readLocalHead(args.exec);

	if (localSha !== args.expectedSha) {
		throw new Error(`local HEAD ${localSha} does not match expected ${args.expectedSha}`);
	}

	const minted = await executeProxy({
		context,
		op: 'vendPushToken',
		params: {},
		now: args.now,
		handlers: args.handlers,
		audit: args.audit,
	});

	if (!minted.ok) {
		throw new Error(minted.error.message);
	}

	const push = parseVend(minted.data);

	let result: CheckpointResult | undefined;
	let checkpointError: Error | undefined;

	try {
		const remoteUrl = `https://github.com/${repo}.git`;
		const refspec = `HEAD:refs/heads/${branch}`;

		const pushed = await execPush({
			exec: args.exec,
			command: `git push --no-verify ${shellQuote(remoteUrl)} ${shellQuote(refspec)}`,
			env: gitPushEnv(push.token),
		});

		if (pushed.exitCode === TIMEOUT_EXIT_CODE) {
			throw new Error(PUSH_TIMED_OUT);
		}

		if (pushed.exitCode !== 0) {
			throw new Error(`git push exited ${pushed.exitCode}`);
		}

		const confirmed = await executeProxy({
			context,
			op: 'readRef',
			params: { ref: `refs/heads/${branch}` },
			now: args.now,
			handlers: args.handlers,
			audit: args.audit,
		});

		if (!confirmed.ok) {
			throw new Error(confirmed.error.message);
		}

		const remoteRef = parseRef(confirmed.data);

		if (remoteRef.sha !== args.expectedSha) {
			throw new Error(`remote sha ${remoteRef.sha} does not match expected ${args.expectedSha}`);
		}

		result = {
			branch,
			sha: args.expectedSha,
			htmlUrl: `https://github.com/${repo}/tree/${branch}`,
		};
	} catch (error) {
		checkpointError = error instanceof Error ? error : new Error(errorMessage(error));
	}

	try {
		await args.revoke(push.token);
	} catch {
		const revokeMessage = 'failed to revoke push token';

		if (checkpointError !== undefined) {
			throw new Error(`${errorMessage(checkpointError)}; ${revokeMessage}`);
		}

		throw new Error(revokeMessage);
	}

	if (checkpointError !== undefined) {
		throw checkpointError;
	}

	if (result === undefined) {
		throw new Error('checkpoint returned no result');
	}

	return result;
}

const PUSH_TIMED_OUT = `git push timed out after ${PUSH_TIMEOUT_MS / 1000} s. The branch may or may not have been updated; checkpointing the same commit again is safe.`;

async function execPush({
	exec,
	command,
	env,
}: {
	exec: CheckpointExec;
	command: string;
	env: GitEnv;
}): ReturnType<CheckpointExec> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	// Tells the sandbox adapter to stop watching a call we no longer wait on.
	const abandoned = new AbortController();

	const silent = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			// Reject first, so this error wins over the abort.
			reject(new Error(PUSH_TIMED_OUT));
			abandoned.abort();
		}, PUSH_TIMEOUT_MS + PUSH_TIMEOUT_GRACE_MS);
	});

	try {
		const pushed = exec(command, { env, timeoutMs: PUSH_TIMEOUT_MS, signal: abandoned.signal });

		return await Promise.race([pushed, silent]);
	} finally {
		clearTimeout(timer);
	}
}

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function gitPushEnv(token: string): GitEnv {
	// GitHub git-over-HTTPS wants Basic x-access-token, not a REST Bearer header.
	const basic = Buffer.from(`x-access-token:${token}`).toString('base64');

	return {
		GIT_CONFIG_COUNT: '2',
		GIT_CONFIG_KEY_0: 'http.extraHeader',
		GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
		GIT_CONFIG_KEY_1: 'http.followRedirects',
		GIT_CONFIG_VALUE_1: 'false',
		GIT_TERMINAL_PROMPT: '0',
	};
}

async function readLocalHead(exec: CheckpointExec): Promise<string> {
	const head = await exec('git rev-parse HEAD', { env: {} });

	if (head.exitCode !== 0) {
		throw new Error(head.stderr || `git rev-parse HEAD exited ${head.exitCode}`);
	}

	const sha = head.stdout.trim();

	if (sha.length === 0) {
		throw new Error('git rev-parse HEAD returned an empty sha');
	}

	return sha;
}

type VendPayload = {
	token: string;
	expiresAt: string;
};

type RefPayload = {
	sha: string;
};

function parseVend(data: JsonValue): VendPayload {
	return parsedOutput(
		v.object({
			token: v.string(),
			expiresAt: v.string(),
		}),
		data,
		'vendPushToken returned an unexpected payload',
	);
}

function parseRef(data: JsonValue): RefPayload {
	return parsedOutput(
		v.object({
			sha: v.string(),
		}),
		data,
		'readRef returned an unexpected payload',
	);
}
