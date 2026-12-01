import {
	DaytonaFileNotFoundError,
	DaytonaNotFoundError,
	DaytonaProcessExecutionTimeoutError,
	SandboxClass,
	SandboxState,
	SnapshotState,
	type CreateSandboxFromSnapshotParams,
	type CreateSnapshotParams,
} from '@daytona/sdk';
import { SandboxDiedError } from '@flue/runtime';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
	assertContainer,
	CONTAINER_AUTO_ARCHIVE_MINUTES,
	CONTAINER_AUTO_STOP_MINUTES,
	CONTAINER_RESOURCES,
	CONTAINER_IMAGE_COMMANDS,
	CONTAINER_SNAPSHOT_NAME,
	createContainerSandbox,
	daytona,
} from './daytona.ts';
import type { DaytonaClientLike, DaytonaSandboxLike } from './daytona.ts';

afterEach(() => {
	vi.useRealTimers();
});

function fileDetails(args: { isDir: boolean; size: number; modifiedAt: string; name: string }) {
	return args;
}

function createFakeSandbox(
	overrides?: Partial<DaytonaSandboxLike> & { files?: Map<string, Buffer> },
): DaytonaSandboxLike {
	const files = overrides?.files ?? new Map<string, Buffer>();
	const dirs = new Set<string>(['/workspace']);
	let state: SandboxState | undefined = overrides?.state ?? 'started';

	const sandbox: DaytonaSandboxLike = {
		id: overrides?.id ?? 'sb-1',
		sandboxClass: overrides?.sandboxClass ?? 'container',
		get state() {
			return state;
		},
		set state(value: SandboxState | undefined) {
			state = value;
		},
		async refreshData() {
			if (overrides?.refreshData) {
				await overrides.refreshData();

				return;
			}
		},
		async stop() {
			if (overrides?.stop) {
				await overrides.stop();

				return;
			}

			state = 'stopped';
		},
		async start() {
			if (overrides?.start) {
				await overrides.start();

				return;
			}

			state = 'started';
		},
		fs: overrides?.fs ?? {
			async downloadFile(remotePath: string) {
				const content = files.get(remotePath);

				if (!content) {
					throw new DaytonaFileNotFoundError(`missing ${remotePath}`);
				}

				return content;
			},
			async uploadFile(file: Buffer, remotePath: string) {
				files.set(remotePath, file);
			},
			async getFileDetails(path: string) {
				if (dirs.has(path)) {
					return fileDetails({
						isDir: true,
						size: 0,
						modifiedAt: '2026-08-30T00:00:00.000Z',
						name: path,
					});
				}

				const content = files.get(path);

				if (!content) {
					throw new DaytonaFileNotFoundError(`missing ${path}`);
				}

				return fileDetails({
					isDir: false,
					size: content.byteLength,
					modifiedAt: '2026-08-30T12:00:00.000Z',
					name: path,
				});
			},
			async listFiles(path: string) {
				if (!dirs.has(path)) {
					throw new DaytonaFileNotFoundError(`missing ${path}`);
				}

				const prefix = path.endsWith('/') ? path : `${path}/`;
				const names = new Set<string>();

				for (const filePath of files.keys()) {
					if (filePath.startsWith(prefix)) {
						const rest = filePath.slice(prefix.length);
						const name = rest.split('/')[0];

						if (name) names.add(name);
					}
				}

				return [...names].map((name) => ({ name }));
			},
			async createFolder(path: string) {
				dirs.add(path);
			},
			async deleteFile(path: string) {
				if (!files.delete(path) && !dirs.delete(path)) {
					throw new DaytonaFileNotFoundError(`missing ${path}`);
				}
			},
		},
		process: overrides?.process ?? {
			async executeCommand(command, cwd, env, timeout) {
				return {
					exitCode: 0,
					result: `${command}|${cwd ?? ''}|${JSON.stringify(env ?? {})}|${timeout ?? ''}`,
				};
			},
		},
	};

	return sandbox;
}

describe('daytona factory', () => {
	test('exec forwards cwd, env, and timeout rounded up to seconds', async () => {
		const sandbox = createFakeSandbox();
		const flueSandbox = await daytona(sandbox, { cwd: '/workspace' }).createSandbox({ id: 'c1' });

		const result = await flueSandbox.exec('ls', {
			cwd: '/workspace/repo',
			env: { FOO: 'bar' },
			timeoutMs: 1500,
		});

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toBe('ls|/workspace/repo|{"FOO":"bar"}|2');
		expect(result.stderr).toBe('');
	});

	test('exec maps a provider timeout to exit code 124', async () => {
		const sandbox = createFakeSandbox({
			process: {
				async executeCommand() {
					throw new DaytonaProcessExecutionTimeoutError('timed out');
				},
			},
		});

		const flueSandbox = await daytona(sandbox, { cwd: '/workspace' }).createSandbox({ id: 'c1' });

		const result = await flueSandbox.exec('sleep 10', { timeoutMs: 1000 });

		expect(result.exitCode).toBe(124);
		expect(result.stderr).toContain('1000');
	});

	test('reads and writes files through the Daytona filesystem', async () => {
		const sandbox = createFakeSandbox();
		const flueSandbox = await daytona(sandbox, { cwd: '/workspace' }).createSandbox({ id: 'c1' });

		await flueSandbox.writeFile('/workspace/hello.txt', 'hi');
		await expect(flueSandbox.readFile('/workspace/hello.txt')).resolves.toBe('hi');
		await expect(flueSandbox.exists('/workspace/hello.txt')).resolves.toBe(true);
		await expect(flueSandbox.exists('/workspace/missing.txt')).resolves.toBe(false);

		const stat = await flueSandbox.stat('/workspace/hello.txt');
		expect(stat.isFile).toBe(true);
		expect(stat.isDirectory).toBe(false);
		expect(stat.size).toBe(2);
		expect(stat.mtime?.toISOString()).toBe('2026-08-30T12:00:00.000Z');
		expect(stat.isSymbolicLink).toBeUndefined();
	});

	test('readdir, mkdir, and rm use native filesystem calls', async () => {
		const sandbox = createFakeSandbox();
		const flueSandbox = await daytona(sandbox, { cwd: '/workspace' }).createSandbox({ id: 'c1' });

		await flueSandbox.mkdir('/workspace/src');
		await flueSandbox.writeFile('/workspace/src/a.ts', 'a');
		await expect(flueSandbox.readdir('/workspace/src')).resolves.toEqual(['a.ts']);
		await flueSandbox.rm('/workspace/src/a.ts');
		await expect(flueSandbox.exists('/workspace/src/a.ts')).resolves.toBe(false);
	});

	test('rejects in-flight work with SandboxDiedError when the sandbox is gone', async () => {
		vi.useFakeTimers();

		const sandbox = createFakeSandbox({
			process: {
				async executeCommand() {
					return await new Promise(() => {});
				},
			},
		});

		sandbox.refreshData = async () => {
			sandbox.state = 'destroyed';
		};

		const flueSandbox = await daytona(sandbox, { cwd: '/workspace' }).createSandbox({ id: 'c1' });

		const pending = flueSandbox.exec('sleep 30');
		// oxlint-disable-next-line vitest/valid-expect -- assertion must attach before fake timers fire
		const rejection = expect(pending).rejects.toBeInstanceOf(SandboxDiedError);
		await vi.advanceTimersByTimeAsync(5_000);
		await rejection;
	});

	test('rejects in-flight work when the sandbox lookup returns not found', async () => {
		vi.useFakeTimers();

		const sandbox = createFakeSandbox({
			process: {
				async executeCommand() {
					return await new Promise(() => {});
				},
			},
		});

		sandbox.refreshData = async () => {
			throw new DaytonaNotFoundError('sandbox deleted');
		};

		const flueSandbox = await daytona(sandbox, { cwd: '/workspace' }).createSandbox({ id: 'c1' });
		let failure: Error | undefined;
		void flueSandbox.exec('sleep 30').catch((cause) => {
			failure = cause instanceof Error ? cause : new Error('exec failed');
		});

		await vi.advanceTimersByTimeAsync(5_000);

		expect(failure).toBeInstanceOf(SandboxDiedError);
	});
});

describe('container lease', () => {
	test('toolchain snapshot enables git, corepack/pnpm, and native builds', () => {
		expect(CONTAINER_SNAPSHOT_NAME).toBe('slack-agent-container-v2');
		expect(CONTAINER_IMAGE_COMMANDS.join('\n')).toMatch(/git/);
		expect(CONTAINER_IMAGE_COMMANDS.join('\n')).toMatch(/corepack enable/);
		expect(CONTAINER_IMAGE_COMMANDS.join('\n')).toMatch(/build-essential/);
	});

	test('assertContainer rejects a Linux VM sandbox', () => {
		expect(() => assertContainer(createFakeSandbox({ sandboxClass: 'linux-vm' }))).toThrow(
			/container/,
		);
	});

	test('creates a retained container with the specified lifecycle', async () => {
		const created: CreateSandboxFromSnapshotParams[] = [];
		const snapshots: CreateSnapshotParams[] = [];
		const sandbox = createFakeSandbox({ id: 'container-1' });

		const client: DaytonaClientLike = {
			async create(params) {
				if (params !== undefined) created.push(params);

				return sandbox;
			},
			async get() {
				throw new DaytonaNotFoundError('missing named sandbox');
			},
			async *list() {},
			snapshot: {
				async get() {
					throw new DaytonaNotFoundError('missing snapshot');
				},
				async activate() {
					throw new Error('should not activate a snapshot');
				},
				async create(params) {
					snapshots.push(params);

					return { name: CONTAINER_SNAPSHOT_NAME, sandboxClass: SandboxClass.CONTAINER };
				},
			},
		};

		await createContainerSandbox(client, { conversationId: 'conv-1' });

		expect(snapshots).toEqual([
			expect.objectContaining({
				name: CONTAINER_SNAPSHOT_NAME,
				sandboxClass: 'container',
				resources: CONTAINER_RESOURCES,
			}),
		]);
		expect(created).toEqual([
			expect.objectContaining({
				snapshot: CONTAINER_SNAPSHOT_NAME,
				autoStopInterval: CONTAINER_AUTO_STOP_MINUTES,
				autoPauseInterval: 0,
				autoArchiveInterval: CONTAINER_AUTO_ARCHIVE_MINUTES,
				autoDeleteInterval: -1,
				ephemeral: false,
				labels: { flueConversationId: 'conv-1' },
			}),
		]);
	});

	/** Advances fake time in steps: the sandbox name is hashed off the fake clock. */
	async function settleWithFakeTimers<T>(promise: Promise<T>): Promise<T> {
		const progress = { settled: false };

		promise.then(
			() => (progress.settled = true),
			() => (progress.settled = true),
		);

		while (!progress.settled) {
			await vi.advanceTimersByTimeAsync(1_000);
		}

		return promise;
	}

	function clientWithSnapshotStates(states: SnapshotState[], events: string[]): DaytonaClientLike {
		const remaining = [...states];

		return {
			async create() {
				events.push('create sandbox');

				return createFakeSandbox({ id: 'container-1' });
			},
			async get() {
				throw new DaytonaNotFoundError('missing named sandbox');
			},
			async *list() {},
			snapshot: {
				async get() {
					const state = remaining.length > 1 ? remaining.shift() : remaining[0];
					events.push(`get ${state}`);

					return { sandboxClass: SandboxClass.CONTAINER, state };
				},
				async activate(name) {
					events.push(`activate ${name}`);

					return { sandboxClass: SandboxClass.CONTAINER, state: SnapshotState.BUILDING };
				},
				async create() {
					throw new Error('snapshot already exists');
				},
			},
		};
	}

	test('reactivates an inactive snapshot and waits for it to build before creating a sandbox', async () => {
		vi.useFakeTimers();

		const events: string[] = [];

		const client = clientWithSnapshotStates(
			[SnapshotState.INACTIVE, SnapshotState.BUILDING, SnapshotState.ACTIVE],
			events,
		);

		await settleWithFakeTimers(createContainerSandbox(client, { conversationId: 'conv-1' }));

		expect(events).toEqual([
			'get inactive',
			`activate ${CONTAINER_SNAPSHOT_NAME}`,
			'get building',
			'get active',
			'create sandbox',
		]);
	});

	test('waits for a snapshot another conversation is already building', async () => {
		vi.useFakeTimers();

		const events: string[] = [];
		const client = clientWithSnapshotStates([SnapshotState.PENDING, SnapshotState.ACTIVE], events);

		await settleWithFakeTimers(createContainerSandbox(client, { conversationId: 'conv-1' }));

		expect(events).toEqual(['get pending', 'get active', 'create sandbox']);
	});

	test('fails without creating a sandbox when the snapshot build fails', async () => {
		vi.useFakeTimers();

		const events: string[] = [];

		const client = clientWithSnapshotStates(
			[SnapshotState.INACTIVE, SnapshotState.BUILD_FAILED],
			events,
		);

		await expect(
			settleWithFakeTimers(createContainerSandbox(client, { conversationId: 'conv-1' })),
		).rejects.toThrow(/build_failed/);

		expect(events).not.toContain('create sandbox');
	});

	test('gives up when the snapshot never becomes active', async () => {
		vi.useFakeTimers();

		const events: string[] = [];
		const client = clientWithSnapshotStates([SnapshotState.BUILDING], events);

		await expect(
			settleWithFakeTimers(createContainerSandbox(client, { conversationId: 'conv-1' })),
		).rejects.toThrow(/still building/);

		expect(events).not.toContain('create sandbox');
	});

	test('reuses the single sandbox already labeled for the conversation', async () => {
		const existing = createFakeSandbox({ id: 'container-existing' });
		const created: CreateSandboxFromSnapshotParams[] = [];
		const requestedNames: string[] = [];

		const client = {
			async create(params: CreateSandboxFromSnapshotParams) {
				created.push(params);

				return createFakeSandbox({ id: 'container-new' });
			},
			async get(name: string) {
				requestedNames.push(name);
				throw new DaytonaNotFoundError('missing named sandbox');
			},
			async *list() {
				yield existing;
			},
			snapshot: {
				async get() {
					throw new Error('snapshot lookup should not run when reusing a sandbox');
				},
				async activate() {
					throw new Error('should not activate a snapshot');
				},
				async create() {
					throw new Error('snapshot creation should not run when reusing a sandbox');
				},
			},
		};

		const sandbox = await createContainerSandbox(client, { conversationId: 'conv-1' });

		expect(sandbox).toBe(existing);
		expect(created).toEqual([]);
		expect(requestedNames).toEqual([expect.stringMatching(/^slack-agent-[0-9a-f]{32}$/)]);
	});

	test.each(['stopped', 'archived'] as const)(
		'starts a %s sandbox before reusing it',
		async (state) => {
			const events: string[] = [];
			const existing = createFakeSandbox({ id: `container-${state}`, state });
			existing.start = async () => {
				events.push('start');
				existing.state = 'started';
			};

			const client = {
				async create() {
					throw new Error('should not create a replacement');
				},
				async get() {
					return existing;
				},
				async *list() {},
				snapshot: {
					async get() {
						throw new Error('should not inspect a snapshot');
					},
					async activate() {
						throw new Error('should not activate a snapshot');
					},
					async create() {
						throw new Error('should not create a snapshot');
					},
				},
			};

			const sandbox = await createContainerSandbox(client, { conversationId: 'conv-1' });

			expect(sandbox).toBe(existing);
			expect(events).toEqual(['start']);
		},
	);

	test('creates a deterministically named sandbox when none exists', async () => {
		const created: CreateSandboxFromSnapshotParams[] = [];
		const requestedNames: string[] = [];
		const sandbox = createFakeSandbox({ id: 'container-new' });

		const client = {
			async create(params: CreateSandboxFromSnapshotParams) {
				created.push(params);

				return sandbox;
			},
			async get(name: string) {
				requestedNames.push(name);
				throw new DaytonaNotFoundError('missing named sandbox');
			},
			async *list() {},
			snapshot: {
				async get() {
					return { sandboxClass: SandboxClass.CONTAINER };
				},
				async activate() {
					throw new Error('should not activate a snapshot');
				},
				async create() {
					throw new Error('snapshot already exists');
				},
			},
		};

		await createContainerSandbox(client, { conversationId: 'conv-1' });

		const expectedName = requestedNames[0];
		expect(expectedName).toMatch(/^slack-agent-[0-9a-f]{32}$/);
		expect(created).toEqual([
			expect.objectContaining({
				name: expectedName,
				labels: { flueConversationId: 'conv-1' },
			}),
		]);
	});

	test('fails closed when more than one legacy sandbox has the conversation label', async () => {
		const client = {
			async create() {
				return createFakeSandbox({ id: 'container-new' });
			},
			async get() {
				throw new DaytonaNotFoundError('missing named sandbox');
			},
			async *list() {
				yield createFakeSandbox({ id: 'container-1' });
				yield createFakeSandbox({ id: 'container-2' });
			},
			snapshot: {
				async get() {
					throw new Error('should not inspect a snapshot');
				},
				async activate() {
					throw new Error('should not activate a snapshot');
				},
				async create() {
					throw new Error('should not create a snapshot');
				},
			},
		};

		await expect(createContainerSandbox(client, { conversationId: 'conv-1' })).rejects.toThrow(
			/multiple Daytona sandboxes/,
		);
	});
});
