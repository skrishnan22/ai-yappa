import {
	DaytonaFileNotFoundError,
	DaytonaNotFoundError,
	DaytonaProcessExecutionTimeoutError,
	DaytonaRateLimitError,
	DaytonaValidationError,
	SandboxClass,
	SandboxState,
	SnapshotState,
	type CreateSandboxFromSnapshotParams,
	type CreateSnapshotParams,
} from '@daytona/sdk';
import { FlueError, SandboxDiedError } from '@flue/runtime';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
	assertContainer,
	CONTAINER_AUTO_ARCHIVE_MINUTES,
	CONTAINER_AUTO_STOP_MINUTES,
	CONTAINER_RESOURCES,
	CONTAINER_SNAPSHOT_NAME,
	createContainerSandbox,
	daytona,
	SandboxCapacityError,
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
	let autoStopInterval = overrides?.autoStopInterval ?? 15;

	const sandbox: DaytonaSandboxLike = {
		id: overrides?.id ?? 'sb-1',
		sandboxClass: overrides?.sandboxClass ?? 'container',
		get state() {
			return state;
		},
		set state(value: SandboxState | undefined) {
			state = value;
		},
		get autoStopInterval() {
			return autoStopInterval;
		},
		set autoStopInterval(value: number | undefined) {
			autoStopInterval = value ?? 15;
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
		async setAutostopInterval(interval: number) {
			if (overrides?.setAutostopInterval) {
				await overrides.setAutostopInterval(interval);

				return;
			}

			autoStopInterval = interval;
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

	test.each([
		[
			'when the sandbox is destroyed',
			(sandbox: DaytonaSandboxLike) => {
				sandbox.state = 'destroyed';
			},
		],
		[
			'when the sandbox lookup returns not found',
			() => {
				throw new DaytonaNotFoundError('sandbox deleted');
			},
		],
	])('rejects in-flight work with SandboxDiedError %s', async (_label, trigger) => {
		vi.useFakeTimers();

		const sandbox = createFakeSandbox({
			process: {
				async executeCommand() {
					return await new Promise(() => {});
				},
			},
		});

		sandbox.refreshData = async () => {
			trigger(sandbox);
		};

		const flueSandbox = await daytona(sandbox, { cwd: '/workspace' }).createSandbox({ id: 'c1' });
		const pending = flueSandbox.exec('sleep 30');
		// oxlint-disable-next-line vitest/valid-expect -- assertion must attach before fake timers fire
		const rejection = expect(pending).rejects.toBeInstanceOf(SandboxDiedError);
		await vi.advanceTimersByTimeAsync(5_000);
		await rejection;
	});

	test.each([
		['between probes', 0],
		['while a probe is in flight', 5_000],
	])('stops polling an exec the caller aborts %s', async (_label, abortAfterMs) => {
		vi.useFakeTimers();

		const sandbox = createFakeSandbox({
			process: {
				async executeCommand() {
					return await new Promise(() => {});
				},
			},
		});

		let answerProbe = () => {};

		const refreshData = vi.fn<() => Promise<void>>(
			() =>
				new Promise((resolve) => {
					answerProbe = resolve;
				}),
		);

		sandbox.refreshData = refreshData;

		const flueSandbox = await daytona(sandbox, { cwd: '/workspace' }).createSandbox({ id: 'c1' });
		const abandoned = new AbortController();
		const pending = flueSandbox.exec('sleep 30', { signal: abandoned.signal });
		// oxlint-disable-next-line vitest/valid-expect -- assertion must attach before the abort
		const rejection = expect(pending).rejects.toThrow(/abort/i);
		await vi.advanceTimersByTimeAsync(abortAfterMs);
		abandoned.abort();
		await rejection;
		answerProbe();
		const probes = refreshData.mock.calls.length;
		await vi.advanceTimersByTimeAsync(60_000);

		expect(refreshData).toHaveBeenCalledTimes(probes);
		expect(vi.getTimerCount()).toBe(0);
	});

	test('restarts a sandbox that auto-stopped during an idle gap before the next call', async () => {
		vi.useFakeTimers();

		const events: string[] = [];
		let serverStopped = false;
		const sandbox = createFakeSandbox({ id: 'c1', state: 'started' });

		sandbox.refreshData = async () => {
			events.push('refresh');

			if (serverStopped) sandbox.state = 'stopped';
		};

		sandbox.start = async () => {
			events.push('start');
			serverStopped = false;
			sandbox.state = 'started';
		};

		sandbox.fs.downloadFile = async (path) => {
			events.push(`read:${path}`);

			if (sandbox.state !== 'started') {
				throw new Error('sandbox is not started');
			}

			return Buffer.from(`contents:${path}`, 'utf8');
		};

		const flueSandbox = await daytona(sandbox, { cwd: '/workspace' }).createSandbox({ id: 'c1' });

		// Active calls within the idle threshold do not probe refreshData.
		const initial = await flueSandbox.readFile('a.txt');
		expect(initial).toBe('contents:/workspace/a.txt');
		expect(events).toEqual(['read:/workspace/a.txt']);

		// After >2 minutes without Daytona calls, the container auto-stopped on the server.
		serverStopped = true;
		await vi.advanceTimersByTimeAsync(3 * 60_000);

		// Concurrent tool calls serialize into one restart and both succeed.
		const [first, second] = await Promise.all([
			flueSandbox.readFile('b.txt'),
			flueSandbox.readFile('c.txt'),
		]);

		expect(first).toBe('contents:/workspace/b.txt');
		expect(second).toBe('contents:/workspace/c.txt');
		expect(events).toEqual([
			'read:/workspace/a.txt',
			'refresh',
			'start',
			'read:/workspace/b.txt',
			'read:/workspace/c.txt',
		]);
	});

	test('waits for a stopping sandbox to finish stopping and then restarts it', async () => {
		vi.useFakeTimers();

		const events: string[] = [];
		let serverState: SandboxState = 'started';
		const sandbox = createFakeSandbox({ id: 'c1', state: 'started' });

		sandbox.refreshData = async () => {
			events.push(`refresh:${serverState}`);
			sandbox.state = serverState;
		};

		sandbox.waitUntilStopped = async () => {
			events.push('waitUntilStopped');
			serverState = 'stopped';
			sandbox.state = 'stopped';
		};

		sandbox.start = async () => {
			events.push('start');
			serverState = 'started';
			sandbox.state = 'started';
		};

		sandbox.fs.downloadFile = async (path) => {
			events.push(`read:${path}`);

			return Buffer.from(`contents:${path}`, 'utf8');
		};

		const flueSandbox = await daytona(sandbox, { cwd: '/workspace' }).createSandbox({ id: 'c1' });
		await flueSandbox.readFile('a.txt');

		serverState = 'stopping';
		await vi.advanceTimersByTimeAsync(3 * 60_000);

		const result = await flueSandbox.readFile('b.txt');
		expect(result).toBe('contents:/workspace/b.txt');
		expect(events).toEqual([
			'read:/workspace/a.txt',
			'refresh:stopping',
			'waitUntilStopped',
			'refresh:stopped',
			'start',
			'read:/workspace/b.txt',
		]);
	});

	test('keeps probing if a call fails right after an idle check saw started', async () => {
		vi.useFakeTimers();

		let serverState: SandboxState = 'started';
		const events: string[] = [];
		const sandbox = createFakeSandbox({ id: 'c1', state: 'started' });

		sandbox.refreshData = async () => {
			events.push(`refresh:${serverState}`);
			sandbox.state = serverState;
		};

		sandbox.start = async () => {
			events.push('start');
			serverState = 'started';
			sandbox.state = 'started';
		};

		let failOnce = true;

		sandbox.fs.downloadFile = async (path) => {
			events.push(`read:${path}`);

			if (failOnce && path === '/workspace/b.txt') {
				failOnce = false;
				// Simulate Daytona auto-stopping right after refreshData saw started.
				serverState = 'stopped';
				throw new Error('sandbox is not started');
			}

			return Buffer.from(`contents:${path}`, 'utf8');
		};

		const flueSandbox = await daytona(sandbox, { cwd: '/workspace' }).createSandbox({ id: 'c1' });
		await flueSandbox.readFile('a.txt');

		// Idle check sees started, then the call fails as the container stops.
		await vi.advanceTimersByTimeAsync(2 * 60_000 + 59_000);
		await expect(flueSandbox.readFile('b.txt')).rejects.toThrow('sandbox is not started');

		// A retry 5s later must re-probe and restart instead of assuming the sandbox is active.
		await vi.advanceTimersByTimeAsync(5_000);
		const recovered = await flueSandbox.readFile('b.txt');
		expect(recovered).toBe('contents:/workspace/b.txt');
		expect(events).toEqual([
			'read:/workspace/a.txt',
			'refresh:started',
			'read:/workspace/b.txt',
			'refresh:stopped',
			'start',
			'read:/workspace/b.txt',
		]);
	});
});

describe('container lease', () => {
	function createFakeClient(
		overrides: Partial<Omit<DaytonaClientLike, 'snapshot'>> & {
			snapshot?: Partial<DaytonaClientLike['snapshot']>;
		} = {},
	): DaytonaClientLike {
		return {
			async create() {
				return createFakeSandbox({ id: 'container-new' });
			},
			async get() {
				throw new DaytonaNotFoundError('missing named sandbox');
			},
			async *list() {},
			...overrides,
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
				...overrides.snapshot,
			},
		};
	}

	test('assertContainer rejects a Linux VM sandbox', () => {
		expect(() => assertContainer(createFakeSandbox({ sandboxClass: 'linux-vm' }))).toThrow(
			/container/,
		);
	});

	test('creates a deterministically named, retained container with the specified lifecycle', async () => {
		const created: CreateSandboxFromSnapshotParams[] = [];
		const snapshots: CreateSnapshotParams[] = [];
		const requestedNames: string[] = [];
		const sandbox = createFakeSandbox({ id: 'container-1' });

		const client = createFakeClient({
			async create(params) {
				if (params) created.push(params);

				return sandbox;
			},
			async get(name) {
				requestedNames.push(name);
				throw new DaytonaNotFoundError('missing named sandbox');
			},
			snapshot: {
				async get() {
					throw new DaytonaNotFoundError('missing snapshot');
				},
				async create(params) {
					snapshots.push(params);

					return { name: CONTAINER_SNAPSHOT_NAME, sandboxClass: SandboxClass.CONTAINER };
				},
			},
		});

		await createContainerSandbox(client, { conversationId: 'conv-1' });

		const expectedName = requestedNames[0];
		expect(expectedName).toMatch(/^slack-agent-[0-9a-f]{32}$/);
		expect(CONTAINER_AUTO_STOP_MINUTES).toBe(3);
		expect(snapshots).toEqual([
			expect.objectContaining({
				name: CONTAINER_SNAPSHOT_NAME,
				sandboxClass: 'container',
				resources: CONTAINER_RESOURCES,
			}),
		]);
		expect(created).toEqual([
			expect.objectContaining({
				name: expectedName,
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

		return createFakeClient({
			async create() {
				events.push('create sandbox');

				return createFakeSandbox({ id: 'container-1' });
			},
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
			},
		});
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

		const client = createFakeClient({
			async create(params) {
				if (params) created.push(params);

				return createFakeSandbox({ id: 'container-new' });
			},
			async get(name) {
				requestedNames.push(name);
				throw new DaytonaNotFoundError('missing named sandbox');
			},
			async *list() {
				yield existing;
			},
		});

		const sandbox = await createContainerSandbox(client, { conversationId: 'conv-1' });

		expect(sandbox).toBe(existing);
		expect(existing.autoStopInterval).toBe(CONTAINER_AUTO_STOP_MINUTES);
		expect(created).toEqual([]);
		expect(requestedNames).toEqual([expect.stringMatching(/^slack-agent-[0-9a-f]{32}$/)]);
	});

	test('does not rewrite auto-stop when the reused sandbox already matches policy', async () => {
		const existing = createFakeSandbox({
			id: 'container-existing',
			autoStopInterval: CONTAINER_AUTO_STOP_MINUTES,
		});

		existing.setAutostopInterval = async () => {
			throw new Error('auto-stop interval should already match');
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
		expect(existing.autoStopInterval).toBe(CONTAINER_AUTO_STOP_MINUTES);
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

			const client = createFakeClient({
				async create() {
					throw new Error('should not create a replacement');
				},
				async get() {
					return existing;
				},
			});

			const sandbox = await createContainerSandbox(client, { conversationId: 'conv-1' });

			expect(sandbox).toBe(existing);
			expect(events).toEqual(['start']);
			expect(existing.autoStopInterval).toBe(CONTAINER_AUTO_STOP_MINUTES);
		},
	);

	test('fails closed when more than one legacy sandbox has the conversation label', async () => {
		const client = createFakeClient({
			async *list() {
				yield createFakeSandbox({ id: 'container-1' });
				yield createFakeSandbox({ id: 'container-2' });
			},
		});

		await expect(createContainerSandbox(client, { conversationId: 'conv-1' })).rejects.toThrow(
			/multiple Daytona sandboxes/,
		);
	});

	test('surfaces Daytona quota rejections as a caller-safe FlueError', async () => {
		const cause = new DaytonaValidationError(
			"Total memory limit exceeded. Maximum allowed: 10GiB.\nTo increase concurrency limits, upgrade your organization's Tier by visiting https://app.daytona.io/dashboard/limits.",
		);

		const client = createFakeClient({
			snapshot: {
				async get() {
					return { sandboxClass: 'container', state: 'active' };
				},
			},
			async create() {
				throw cause;
			},
		});

		let caught: unknown;

		try {
			await createContainerSandbox(client, { conversationId: 'conv-1' });
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(SandboxCapacityError);
		expect(caught).toBeInstanceOf(FlueError);

		if (!(caught instanceof SandboxCapacityError)) {
			throw new Error('Expected SandboxCapacityError');
		}

		expect(caught.message).toBe(
			'Daytona sandbox capacity reached (Total memory limit exceeded. Maximum allowed: 10GiB.) — wait for idle sandboxes to stop or raise the Daytona tier limit.',
		);
		expect(caught.cause).toBe(cause);
	});

	test('surfaces Daytona rate limits when starting a stopped sandbox', async () => {
		const existing = createFakeSandbox({ id: 'container-stopped', state: 'stopped' });
		existing.start = async () => {
			throw new DaytonaRateLimitError('Too many requests');
		};

		const client = createFakeClient({
			async get() {
				return existing;
			},
		});

		let caught: unknown;

		try {
			await createContainerSandbox(client, { conversationId: 'conv-1' });
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(SandboxCapacityError);
		expect(caught).toBeInstanceOf(FlueError);

		if (!(caught instanceof SandboxCapacityError)) {
			throw new Error('Expected SandboxCapacityError');
		}

		expect(caught.message).toContain('Daytona rate limit reached');
	});

	test('does not wrap unrelated Daytona validation errors as capacity errors', async () => {
		const cause = new DaytonaValidationError('Invalid snapshot name');

		const client = createFakeClient({
			snapshot: {
				async get() {
					return { sandboxClass: 'container', state: 'active' };
				},
			},
			async create() {
				throw cause;
			},
		});

		await expect(createContainerSandbox(client, { conversationId: 'conv-1' })).rejects.toBe(cause);
	});
});
