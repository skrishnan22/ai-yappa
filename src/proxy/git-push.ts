/**
 * Git's smart-HTTP push, spoken by the Worker (ADR 0026). The sandbox only
 * builds a pack; the installation token never enters it. The server applies
 * the update only while the branch still points at `oldSha`.
 */
export const ABSENT_SHA = '0'.repeat(40);

const FLUSH = '0000';

export type PushBranch = {
	repo: string;
	branch: string;
	/** The branch's current commit, or `ABSENT_SHA` to create it. */
	oldSha: string;
	newSha: string;
	pack: Uint8Array;
	token: string;
};

export async function pushPack({
	repo,
	branch,
	oldSha,
	newSha,
	pack,
	token,
}: PushBranch): Promise<void> {
	const ref = `refs/heads/${branch}`;
	const command = pktLine(`${oldSha} ${newSha} ${ref}\0report-status agent=slack-agent`);

	const response = await fetch(`https://github.com/${repo}.git/git-receive-pack`, {
		method: 'POST',
		headers: {
			// GitHub git-over-HTTPS wants Basic x-access-token, not a REST Bearer header.
			authorization: `Basic ${btoa(`x-access-token:${token}`)}`,
			'content-type': 'application/x-git-receive-pack-request',
			accept: 'application/x-git-receive-pack-result',
			'user-agent': 'slack-agent',
		},
		body: new Blob([command, FLUSH, new Uint8Array(pack)]),
		// Never forward the credential to another host.
		redirect: 'manual',
	});

	if (response.status !== 200) throw new Error(`GitHub ${response.status} while pushing`);

	const report = await response.text();
	assertPushAccepted(report, ref);
}

function pktLine(payload: string): string {
	const length = new TextEncoder().encode(payload).byteLength + 4;

	return `${length.toString(16).padStart(4, '0')}${payload}`;
}

/** Accepts only an explicit `unpack ok` and `ok <ref>`; anything else is a failure. */
export function assertPushAccepted(report: string, ref: string): void {
	const lines = reportLines(report);
	const unpack = lines.find((line) => line.startsWith('unpack '));

	if (unpack !== 'unpack ok') {
		throw new Error(`GitHub could not read the pushed commits: ${unpack ?? 'no push report'}`);
	}

	if (lines.includes(`ok ${ref}`)) return;
	const refusal = lines.find((line) => line.startsWith(`ng ${ref} `));

	throw new Error(
		`GitHub refused the push: ${refusal?.slice(`ng ${ref} `.length) ?? 'no result for the branch'}`,
	);
}

function reportLines(report: string): string[] {
	const bytes = new TextEncoder().encode(report);
	const decoder = new TextDecoder();
	const lines: string[] = [];
	let offset = 0;

	while (offset + 4 <= bytes.length) {
		const header = decoder.decode(bytes.subarray(offset, offset + 4));

		if (!/^[0-9a-f]{4}$/i.test(header)) break;
		const length = Number.parseInt(header, 16);

		// 0000 is a flush packet; 0001-0003 never occur in a report.
		if (length < 4) break;
		lines.push(decoder.decode(bytes.subarray(offset + 4, offset + length)).trimEnd());
		offset += length;
	}

	return lines;
}
