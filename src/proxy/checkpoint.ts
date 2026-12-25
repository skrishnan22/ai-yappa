import { executeProxy, type AuditSink, type OperationContext, type ProxyHandler } from './ops.ts';
import { assertOpAllowed, canonicalRepo, type ProxyOp } from './policy.ts';
import { ABSENT_SHA } from './git-push.ts';
import { parsedOutput, type JsonValue } from '../json.ts';
import * as v from 'valibot';

/** What a checkpoint needs from the sandbox. No credential is ever passed to it. */
export type CheckpointSandbox = {
	exec(command: string): Promise<{ stdout: string; stderr: string; exitCode: number }>;
	readFileBuffer(path: string): Promise<Uint8Array>;
	rm(path: string, options: { force: boolean }): Promise<void>;
};

const PACK_PATH = '/tmp/slack-agent-checkpoint.pack';

// The pack is held in the Durable Object's memory (128 MB) while it uploads.
export const MAX_PACK_BYTES = 25 * 1024 * 1024;

const FULL_SHA = /^[0-9a-f]{40}$/;

export function workingBranchName(conversationId: string): string {
	const slug = conversationId.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');

	return `agent/${slug.length > 0 ? slug : 'thread'}`;
}

type CheckpointResult = {
	branch: string;
	sha: string;
	htmlUrl: string;
};

/**
 * Publishes the sandbox's HEAD to the conversation's branch. The sandbox packs
 * the commits; the Worker pushes them (ADR 0026).
 */
export async function checkpointWorkingBranch({
	context: requested,
	expectedSha,
	now,
	handlers,
	audit,
	sandbox,
}: {
	context: OperationContext;
	expectedSha: string;
	now: number;
	handlers: Record<ProxyOp, ProxyHandler>;
	audit: AuditSink;
	sandbox: CheckpointSandbox;
}): Promise<CheckpointResult> {
	const repo = canonicalRepo(requested.repo);
	const context = { ...requested, repo };
	const branch = workingBranchName(context.conversationId);
	assertOpAllowed({ submissionType: context.submissionType, op: 'pushBranch' });

	if (!FULL_SHA.test(expectedSha)) throw new Error('expectedSha must be a full 40-character sha');
	const localSha = await readLocalHead(sandbox);

	if (localSha !== expectedSha) {
		throw new Error(`local HEAD ${localSha} does not match expected ${expectedSha}`);
	}

	async function run(op: ProxyOp, params: JsonValue, payload?: Uint8Array): Promise<JsonValue> {
		const result = await executeProxy({ context, op, params, payload, now, handlers, audit });

		if (!result.ok) throw new Error(result.error.message);

		return result.data;
	}

	async function readBranch(): Promise<string | null> {
		const data = await run('readRef', { ref: `refs/heads/${branch}` });

		return parseRef(data);
	}

	const remoteSha = await readBranch();

	if (remoteSha !== expectedSha) {
		if (remoteSha) await assertFastForward({ sandbox, branch, from: remoteSha, to: expectedSha });
		const pack = await packCommits({ sandbox, from: remoteSha, to: expectedSha });
		await run('pushBranch', { oldSha: remoteSha ?? ABSENT_SHA, newSha: expectedSha }, pack);
		const confirmed = await readBranch();

		if (confirmed !== expectedSha) {
			throw new Error(`remote sha ${confirmed} does not match expected ${expectedSha}`);
		}
	}

	return { branch, sha: expectedSha, htmlUrl: `https://github.com/${repo}/tree/${branch}` };
}

async function readLocalHead(sandbox: CheckpointSandbox): Promise<string> {
	const head = await sandbox.exec('git rev-parse HEAD');

	if (head.exitCode !== 0) {
		throw new Error(head.stderr || `git rev-parse HEAD exited ${head.exitCode}`);
	}

	return head.stdout.trim();
}

// `git push` refused these itself. The server accepts any update the token
// may make, so a checkpoint must not silently drop commits already pushed.
async function assertFastForward({
	sandbox,
	branch,
	from,
	to,
}: {
	sandbox: CheckpointSandbox;
	branch: string;
	from: string;
	to: string;
}): Promise<void> {
	if (!FULL_SHA.test(from)) throw new Error('GitHub returned an unexpected branch sha');
	const result = await sandbox.exec(`git merge-base --is-ancestor ${from} ${to}`);

	if (result.exitCode !== 0) {
		throw new Error(
			`${branch} on GitHub is at ${from}, which is not part of the local history. Nothing was pushed.`,
		);
	}
}

/** Every object `to` needs beyond the remote branch and the cloned commits. */
async function packCommits({
	sandbox,
	from,
	to,
}: {
	sandbox: CheckpointSandbox;
	from: string | null;
	to: string;
}): Promise<Uint8Array> {
	const wanted = from ? `echo ${to}; echo ^${from}` : `echo ${to}`;

	try {
		const packed = await sandbox.exec(
			`{ ${wanted}; git rev-parse --not --remotes; } | git pack-objects --revs --stdout -q > ${PACK_PATH} && wc -c < ${PACK_PATH}`,
		);

		if (packed.exitCode !== 0) throw new Error(`git pack-objects exited ${packed.exitCode}`);
		const size = Number(packed.stdout.trim());

		if (!Number.isInteger(size)) throw new Error('git pack-objects reported no size');

		if (size > MAX_PACK_BYTES) {
			throw new Error(
				`This checkpoint is ${size} bytes; the limit is ${MAX_PACK_BYTES}. Remove large files from the commits.`,
			);
		}

		return await sandbox.readFileBuffer(PACK_PATH);
	} finally {
		// A leftover pack is overwritten by the next checkpoint.
		await sandbox.rm(PACK_PATH, { force: true }).catch(() => undefined);
	}
}

function parseRef(data: JsonValue): string | null {
	return parsedOutput(
		v.object({ sha: v.nullable(v.string()) }),
		data,
		'readRef returned an unexpected payload',
	).sha;
}
