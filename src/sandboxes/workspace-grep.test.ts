import { sandboxFromDriver, type SandboxDriver } from '@flue/runtime';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { coworkerSandbox } from './coworker-sandbox.ts';
import { createWorkspaceGrepTool } from './workspace-grep.ts';

afterEach(() => {
	vi.useRealTimers();
});

type ExecResult = { stdout: string; stderr: string; exitCode: number };

/** A sandbox whose shell records every command and answers from `respond`. */
function recordingSandbox({
	hasRipgrep,
	respond = () => ({ stdout: './src/a.ts:1:needle\n', stderr: '', exitCode: 0 }),
	ready = () => ({ stdout: '', stderr: '', exitCode: 0 }),
}: {
	hasRipgrep: boolean;
	respond?: (command: string) => ExecResult;
	/** Answers the warm-up `true`. */
	ready?: () => ExecResult;
}) {
	const commands: string[] = [];

	const unused = async (): Promise<never> => {
		throw new Error('unused');
	};

	const driver: SandboxDriver = {
		readFile: unused,
		readFileBuffer: unused,
		writeFile: unused,
		stat: unused,
		readdir: unused,
		exists: unused,
		mkdir: unused,
		rm: unused,
		async exec(command) {
			commands.push(command);

			if (command === 'rg --version') {
				return { stdout: '', stderr: '', exitCode: hasRipgrep ? 0 : 127 };
			}

			if (command === 'true') return ready();

			return respond(command);
		},
	};

	return { sandbox: sandboxFromDriver(driver, '/workspace/repo'), commands };
}

async function searchCommand({
	hasRipgrep,
	params,
}: {
	hasRipgrep: boolean;
	params: { pattern: string; path?: string; include?: string; literal?: boolean };
}): Promise<string | undefined> {
	const { sandbox, commands } = recordingSandbox({ hasRipgrep });

	await createWorkspaceGrepTool(sandbox).execute('call-1', params);

	return commands.at(-1);
}

describe('workspace grep command', () => {
	test('ripgrep searches hidden files but not .git', async () => {
		await expect(searchCommand({ hasRipgrep: true, params: { pattern: 'deploy' } })).resolves.toBe(
			`rg --hidden --line-number --with-filename --color never --glob '!.git' -- 'deploy' '.'`,
		);
	});

	test.each(['*', '**', '.*'])(
		'ripgrep keeps .git out after an include of %s, since a later glob wins',
		async (include) => {
			await expect(
				searchCommand({ hasRipgrep: true, params: { pattern: 'needle', include } }),
			).resolves.toBe(
				`rg --hidden --line-number --with-filename --color never --glob '${include}' --glob '!.git' -- 'needle' '.'`,
			);
		},
	);

	test('ripgrep turns ignore files off under node_modules, so a package keeps its dist', async () => {
		await expect(
			searchCommand({
				hasRipgrep: true,
				params: {
					pattern: 'resolveGrepBackend',
					path: 'node_modules/@flue/runtime',
					literal: true,
				},
			}),
		).resolves.toBe(
			`rg --hidden --no-ignore --line-number --with-filename --color never --fixed-strings --glob '!.git' -- 'resolveGrepBackend' 'node_modules/@flue/runtime'`,
		);
	});

	test('the grep fallback skips node_modules and .git', async () => {
		await expect(
			searchCommand({ hasRipgrep: false, params: { pattern: 'needle', include: '*.ts' } }),
		).resolves.toBe(
			`grep -rnH --exclude-dir=node_modules --exclude-dir=.git -E --include='*.ts' -- 'needle' '.'`,
		);
	});

	test('the grep fallback judges by the path, not the pattern', async () => {
		await expect(
			searchCommand({ hasRipgrep: false, params: { pattern: "node_modules/.git 'x'" } }),
		).resolves.toBe(
			`grep -rnH --exclude-dir=node_modules --exclude-dir=.git -E -- 'node_modules/.git '\\''x'\\''' '.'`,
		);
	});

	test.each(['node_modules', './packages/app/node_modules/react', '.git', '.git/refs'])(
		'the grep fallback searches an explicit %s path unchanged',
		async (path) => {
			await expect(
				searchCommand({ hasRipgrep: false, params: { pattern: 'needle', path } }),
			).resolves.toBe(`grep -rnH -E -- 'needle' '${path}'`);
		},
	);

	test('a path with a quote is read whole', async () => {
		await expect(
			searchCommand({
				hasRipgrep: false,
				params: { pattern: 'needle', path: "it's/node_modules" },
			}),
		).resolves.toBe(`grep -rnH -E -- 'needle' 'it'\\''s/node_modules'`);
	});
});

describe('workspace grep tool', () => {
	test('a failed search reports the reason Daytona returned in stdout', async () => {
		const { sandbox } = recordingSandbox({
			hasRipgrep: true,
			respond: () => ({
				stdout: 'regex parse error:\n    (a)\\1\nerror: backreferences are not supported',
				stderr: '',
				exitCode: 2,
			}),
		});

		await expect(
			createWorkspaceGrepTool(sandbox).execute('call-1', { pattern: '(a)\\1' }),
		).rejects.toThrow('backreferences are not supported');
	});

	test('a sandbox that fails the warm-up is not probed, and the next search tries again', async () => {
		let readyExit = 124;

		const { sandbox, commands } = recordingSandbox({
			hasRipgrep: true,
			ready: () => ({ stdout: 'timed out', stderr: '', exitCode: readyExit }),
		});

		await expect(
			createWorkspaceGrepTool(sandbox).execute('call-1', { pattern: 'a' }),
		).rejects.toThrow('exit 124');
		expect(commands).toEqual(['true']);

		readyExit = 0;
		await createWorkspaceGrepTool(sandbox).execute('call-2', { pattern: 'a' });

		expect(commands.at(-1)).toMatch(/^rg --hidden /);
	});

	test('probes for ripgrep once per sandbox across tool rebuilds', async () => {
		const { sandbox, commands } = recordingSandbox({ hasRipgrep: true });

		await createWorkspaceGrepTool(sandbox).execute('call-1', { pattern: 'a' });
		// Flue hands each turn's tools a shallow copy of the sandbox.
		await createWorkspaceGrepTool({ ...sandbox }).execute('call-2', { pattern: 'b' });

		expect(commands.filter((command) => command === 'rg --version')).toHaveLength(1);
		expect(commands.filter((command) => command.startsWith('rg --hidden'))).toHaveLength(2);
	});

	test('uses ripgrep when the first search waits longer than the probe timeout for the sandbox', async () => {
		vi.useFakeTimers();

		const { sandbox: repoSandbox, commands } = recordingSandbox({ hasRipgrep: true });

		const factory = coworkerSandbox({
			cwd: '/workspace/repo',
			repo: () => 'acme/widgets',
			async createRepoSandbox() {
				// Creating and hydrating a container takes far longer than 15 seconds.
				await new Promise((resolve) => setTimeout(resolve, 60_000));

				return repoSandbox;
			},
			extraTools: () => [],
		});

		const sandbox = await factory.createSandbox({ id: 'conversation-1' });

		const grep = factory.tools?.(sandbox, { subagents: {} }).find((tool) => tool.name === 'grep');

		const search = grep?.execute('call-1', { pattern: 'needle' });
		await vi.advanceTimersByTimeAsync(60_000);

		await expect(search).resolves.toMatchObject({ details: { matchCount: 1 } });
		expect(commands.at(-1)).toMatch(/^rg --hidden /);
	});
});
