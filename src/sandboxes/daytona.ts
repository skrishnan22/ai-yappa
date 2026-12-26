/**
 * Daytona adapter for Flue.
 *
 * Wraps an already-created Daytona sandbox into Flue's SandboxFactory.
 * Creating, stopping, starting, and deleting the provider sandbox stay
 * application-owned around this factory.
 */
import {
	DaytonaNotFoundError,
	DaytonaProcessExecutionTimeoutError,
	DaytonaRateLimitError,
	DaytonaValidationError,
	Image,
	SandboxClass,
	SandboxState,
	SnapshotState,
	type CreateSandboxFromSnapshotParams,
	type CreateSnapshotParams,
	type ListSandboxesQuery,
} from '@daytona/sdk';
import { FlueError, sandboxFromDriver, SandboxDiedError } from '@flue/runtime';
import type { FileStat, Sandbox, SandboxDriver, SandboxFactory } from '@flue/runtime';

export const CONTAINER_SNAPSHOT_NAME = 'slack-agent-container-v2';

export const CONTAINER_AUTO_STOP_MINUTES = 3;

const IDLE_RECHECK_MS = (CONTAINER_AUTO_STOP_MINUTES - 1) * 60_000;

export const CONTAINER_AUTO_ARCHIVE_MINUTES = 7 * 24 * 60;

export const CONTAINER_RESOURCES = { cpu: 2, memory: 4, disk: 3 };

export const CONTAINER_IMAGE_COMMANDS = [
	'RUN apt-get update && apt-get install -y git build-essential python3 && rm -rf /var/lib/apt/lists/*',
	'RUN corepack enable',
	'RUN mkdir -p /workspace',
	'WORKDIR /workspace',
];

const SANDBOX_LIVENESS_POLL_MS = 5_000;

const SNAPSHOT_READY_POLL_MS = 5_000;

const SNAPSHOT_READY_TIMEOUT_MS = 10 * 60_000;

const PROBE_SILENCE_MS = 10_000;

const DEAD_STATES = new Set<SandboxState>([
	'destroyed',
	'destroying',
	'error',
	'stopped',
	'stopping',
	'paused',
	'pausing',
	'archived',
	'archiving',
	'build_failed',
]);

export type DaytonaSandboxLike = {
	id: string;
	sandboxClass?: SandboxClass;
	state?: SandboxState;
	autoStopInterval?: number;
	refreshData(): Promise<void>;
	stop(timeout?: number, force?: boolean): Promise<void>;
	start(timeout?: number): Promise<void>;
	waitUntilStarted?(timeout?: number): Promise<void>;
	waitUntilStopped?(timeout?: number): Promise<void>;
	delete?(timeout?: number, wait?: boolean): Promise<void>;
	setAutostopInterval?(interval: number): Promise<void>;
	fs: {
		downloadFile(remotePath: string): Promise<Buffer>;
		uploadFile(file: Buffer, remotePath: string): Promise<void>;
		getFileDetails(path: string): Promise<{
			isDir: boolean;
			size: number;
			modifiedAt: string;
			name: string;
		}>;
		listFiles(path: string): Promise<Array<{ name: string }>>;
		createFolder(path: string, mode: string): Promise<void>;
		deleteFile(path: string, recursive?: boolean): Promise<void>;
	};
	process: {
		executeCommand(
			command: string,
			cwd?: string,
			env?: Record<string, string>,
			timeout?: number,
		): Promise<{ exitCode: number; result: string }>;
	};
};

export type DaytonaClientLike = {
	create(
		params?: CreateSandboxFromSnapshotParams,
		options?: { timeout?: number },
	): Promise<DaytonaSandboxLike>;
	get(id: string): Promise<DaytonaSandboxLike>;
	list(query?: ListSandboxesQuery): AsyncIterableIterator<DaytonaSandboxLike>;
	snapshot: {
		get(name: string): Promise<{ sandboxClass?: SandboxClass; state?: SnapshotState }>;
		activate(name: string): Promise<{ sandboxClass?: SandboxClass; state?: SnapshotState }>;
		create(
			params: CreateSnapshotParams,
			options?: { timeout?: number },
		): Promise<{
			sandboxClass?: SandboxClass;
		}>;
	};
};

export interface DaytonaAdapterOptions {
	cwd?: string;
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

function isMissingPathError(cause: unknown): boolean {
	return cause instanceof DaytonaNotFoundError;
}

function containerImage(): Image {
	return Image.base('node:22-bookworm').dockerfileCommands(CONTAINER_IMAGE_COMMANDS);
}

/**
 * Await a Daytona SDK call while watching for sandbox death. Toolbox HTTP
 * can leave a call pending after the sandbox is gone, so a bare await can hang
 * an agent forever. While the call is pending, this polls `refreshData()`
 * and rejects with `SandboxDiedError` once the sandbox is no longer started.
 *
 * There is deliberately no deadline: a started sandbox, however long the call
 * has been running, counts as alive.
 *
 * Liveness only: this never races the caller's abort signal. An abort just stops
 * the polling, since Flue has already rejected the caller by then.
 */
function raceSandboxDeath<T>(
	sandbox: DaytonaSandboxLike,
	operation: string,
	call: Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		let settled = false;
		let polling = true;
		let pollTimer: ReturnType<typeof setTimeout> | undefined;
		let silenceTimer: ReturnType<typeof setTimeout> | undefined;

		const stopPolling = (): void => {
			polling = false;
			clearTimeout(pollTimer);
			clearTimeout(silenceTimer);
		};

		const settle = (complete: () => void): void => {
			if (settled) return;
			settled = true;
			stopPolling();
			signal?.removeEventListener('abort', stopPolling);
			complete();
		};

		const probe = (): void => {
			silenceTimer = setTimeout(() => {
				settle(() => reject(new SandboxDiedError({ operation, reason: 'probe_silent' })));
			}, PROBE_SILENCE_MS);
			sandbox.refreshData().then(
				() => {
					if (settled || !polling) return null;
					clearTimeout(silenceTimer);

					if (sandbox.state !== undefined && DEAD_STATES.has(sandbox.state)) {
						settle(() => reject(new SandboxDiedError({ operation, reason: 'stopped' })));
					} else {
						pollTimer = setTimeout(probe, SANDBOX_LIVENESS_POLL_MS);
					}

					return null;
				},
				(cause) => {
					if (settled || !polling) return null;
					clearTimeout(silenceTimer);

					if (cause instanceof DaytonaNotFoundError) {
						settle(() => reject(new SandboxDiedError({ operation, reason: 'stopped' })));

						return null;
					}

					pollTimer = setTimeout(probe, SANDBOX_LIVENESS_POLL_MS);

					return null;
				},
			);
		};

		pollTimer = setTimeout(probe, SANDBOX_LIVENESS_POLL_MS);
		signal?.addEventListener('abort', stopPolling, { once: true });

		call.then(
			(value) => settle(() => resolve(value)),
			(cause) => settle(() => reject(cause)),
		);
	});
}

class DaytonaSandboxDriver implements SandboxDriver {
	private lastActivityAt = Date.now();
	private restarting: Promise<void> | undefined;

	constructor(private sandbox: DaytonaSandboxLike) {}

	private async ensureRunning(): Promise<void> {
		const idle = Date.now() - this.lastActivityAt >= IDLE_RECHECK_MS;

		const needsStart =
			this.sandbox.state === SandboxState.STOPPED ||
			this.sandbox.state === SandboxState.STOPPING ||
			this.sandbox.state === SandboxState.ARCHIVED ||
			this.sandbox.state === SandboxState.STARTING;

		if (!idle && !needsStart) return;

		if (!this.restarting) {
			this.restarting = (async () => {
				try {
					const { started } = await startConversationSandbox(this.sandbox);

					// Only bump lastActivityAt when the container actually transitioned
					// to started; a control-plane refreshData() on an already-started
					// container does not reset Daytona's idle timer.
					if (started) this.lastActivityAt = Date.now();
				} finally {
					this.restarting = undefined;
				}
			})();
		}

		await this.restarting;
	}

	private async guarded<T>(
		operation: string,
		call: () => Promise<T>,
		signal?: AbortSignal,
	): Promise<T> {
		await this.ensureRunning();
		signal?.throwIfAborted();
		const result = await raceSandboxDeath(this.sandbox, operation, call(), signal);
		this.lastActivityAt = Date.now();

		return result;
	}

	async readFile(path: string): Promise<string> {
		const bytes = await this.guarded('readFile', () => this.sandbox.fs.downloadFile(path));

		return bytes.toString('utf8');
	}

	async readFileBuffer(path: string): Promise<Uint8Array> {
		const bytes = await this.guarded('readFile', () => this.sandbox.fs.downloadFile(path));

		return new Uint8Array(bytes);
	}

	async writeFile(path: string, content: string | Uint8Array): Promise<void> {
		const file =
			content instanceof Uint8Array ? Buffer.from(content) : Buffer.from(content, 'utf8');

		await this.guarded('writeFile', () => this.sandbox.fs.uploadFile(file, path));
	}

	async stat(path: string): Promise<FileStat> {
		const details = await this.guarded('stat', () => this.sandbox.fs.getFileDetails(path));

		return {
			isFile: !details.isDir,
			isDirectory: details.isDir,
			size: details.size,
			mtime: new Date(details.modifiedAt),
		};
	}

	async readdir(path: string): Promise<string[]> {
		const entries = await this.guarded('readdir', () => this.sandbox.fs.listFiles(path));

		return entries.map((entry) => entry.name);
	}

	async exists(path: string): Promise<boolean> {
		try {
			await this.guarded('exists', () => this.sandbox.fs.getFileDetails(path));

			return true;
		} catch (error) {
			if (error instanceof SandboxDiedError) throw error;

			if (isMissingPathError(error)) return false;
			throw error;
		}
	}

	async mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
		if (options?.recursive === true) {
			const result = await this.runCommand('mkdir', `mkdir -p ${shellQuote(path)}`);

			if (result.exitCode !== 0) {
				throw new Error(
					`[flue:daytona] mkdir failed for ${path}: ` +
						(result.stderr || result.stdout || `exit ${result.exitCode}`),
				);
			}

			return;
		}

		await this.guarded('mkdir', () => this.sandbox.fs.createFolder(path, '755'));
	}

	async rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void> {
		try {
			await this.guarded('rm', () => this.sandbox.fs.deleteFile(path, options?.recursive === true));
		} catch (error) {
			if (error instanceof SandboxDiedError) throw error;

			if (options?.force === true && isMissingPathError(error)) return;
			throw error;
		}
	}

	async exec(
		command: string,
		options?: {
			cwd?: string;
			env?: Record<string, string>;
			timeoutMs?: number;
			signal?: AbortSignal;
		},
	): Promise<{ stdout: string; stderr: string; exitCode: number }> {
		return this.runCommand('exec', command, options);
	}

	private async runCommand(
		operation: string,
		command: string,
		options?: {
			cwd?: string;
			env?: Record<string, string>;
			timeoutMs?: number;
			signal?: AbortSignal;
		},
	): Promise<{ stdout: string; stderr: string; exitCode: number }> {
		const timeoutSeconds =
			options?.timeoutMs === undefined ? undefined : Math.ceil(options.timeoutMs / 1000);

		try {
			const response = await this.guarded(
				operation,
				() =>
					this.sandbox.process.executeCommand(command, options?.cwd, options?.env, timeoutSeconds),
				options?.signal,
			);

			return { stdout: response.result, stderr: '', exitCode: response.exitCode };
		} catch (error) {
			if (error instanceof DaytonaProcessExecutionTimeoutError) {
				return {
					stdout: '',
					stderr: `[flue:daytona] Command timed out after ${options?.timeoutMs} milliseconds.`,
					exitCode: 124,
				};
			}

			throw error;
		}
	}
}

export function assertContainer(sandbox: DaytonaSandboxLike): void {
	if (sandbox.sandboxClass !== SandboxClass.CONTAINER) {
		throw new Error(
			`[slack-agent] expected Daytona container sandbox, got ${sandbox.sandboxClass ?? 'unknown'}`,
		);
	}
}

const SNAPSHOT_FAILED_STATES: ReadonlySet<SnapshotState> = new Set([
	SnapshotState.ERROR,
	SnapshotState.BUILD_FAILED,
]);

async function waitForActiveSnapshot(client: DaytonaClientLike): Promise<void> {
	const deadline = Date.now() + SNAPSHOT_READY_TIMEOUT_MS;

	for (;;) {
		await new Promise((resolve) => setTimeout(resolve, SNAPSHOT_READY_POLL_MS));

		const { state } = await client.snapshot.get(CONTAINER_SNAPSHOT_NAME);

		if (!state || state === SnapshotState.ACTIVE) return;

		if (SNAPSHOT_FAILED_STATES.has(state)) {
			throw new Error(`[slack-agent] snapshot ${CONTAINER_SNAPSHOT_NAME} is ${state}`);
		}

		if (Date.now() >= deadline) {
			throw new Error(
				`[slack-agent] snapshot ${CONTAINER_SNAPSHOT_NAME} is still ${state} after ${SNAPSHOT_READY_TIMEOUT_MS / 60_000} minutes`,
			);
		}
	}
}

async function ensureContainerSnapshot(client: DaytonaClientLike): Promise<void> {
	try {
		const snapshot = await client.snapshot.get(CONTAINER_SNAPSHOT_NAME);

		if (snapshot.sandboxClass !== undefined && snapshot.sandboxClass !== SandboxClass.CONTAINER) {
			throw new Error(
				`[slack-agent] snapshot ${CONTAINER_SNAPSHOT_NAME} is ${snapshot.sandboxClass}, not container`,
			);
		}

		// Daytona deactivates snapshots left unused for two weeks, and an
		// inactive snapshot refuses every new sandbox. Activating rebuilds it,
		// and a sandbox cannot start from it until the build finishes.
		if (snapshot.state === SnapshotState.INACTIVE) {
			await client.snapshot.activate(CONTAINER_SNAPSHOT_NAME);
			await waitForActiveSnapshot(client);
		} else if (snapshot.state && snapshot.state !== SnapshotState.ACTIVE) {
			await waitForActiveSnapshot(client);
		}

		return;
	} catch (error) {
		if (!(error instanceof DaytonaNotFoundError)) throw error;
	}

	await client.snapshot.create({
		name: CONTAINER_SNAPSHOT_NAME,
		image: containerImage(),
		sandboxClass: SandboxClass.CONTAINER,
		resources: CONTAINER_RESOURCES,
	});
}

async function sandboxNameForConversation(conversationId: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(conversationId));

	const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(
		'',
	);

	return `slack-agent-${hex.slice(0, 32)}`;
}

async function findConversationSandbox(
	client: DaytonaClientLike,
	args: { conversationId: string; name: string },
): Promise<DaytonaSandboxLike | undefined> {
	try {
		return await client.get(args.name);
	} catch (error) {
		if (!(error instanceof DaytonaNotFoundError)) throw error;
	}

	const matches: DaytonaSandboxLike[] = [];

	for await (const sandbox of client.list({
		labels: { flueConversationId: args.conversationId },
		limit: 2,
	})) {
		matches.push(sandbox);

		if (matches.length === 2) break;
	}

	if (matches.length > 1) {
		throw new Error(
			`[slack-agent] multiple Daytona sandboxes found for conversation ${args.conversationId}`,
		);
	}

	return matches[0];
}

const CAPACITY_LIMIT_PATTERN = /limit exceeded|quota exceeded|concurrency limit/i;

/**
 * Caller-safe FlueError for Daytona quota and rate-limit rejections so Flue's
 * settlement serializer surfaces the actionable reason on the Slack run card
 * instead of masking it as an internal error.
 */
export class SandboxCapacityError extends FlueError {
	constructor(message: string, cause: unknown) {
		super({
			type: 'sandbox_capacity_exceeded',
			message,
			details: '',
			dev: cause instanceof Error ? cause.message : String(cause),
			cause,
		});
		this.name = 'SandboxCapacityError';
	}
}

function rethrowSandboxCapacityError(cause: unknown): never {
	if (cause instanceof DaytonaRateLimitError) {
		throw new SandboxCapacityError('Daytona rate limit reached — retry in a moment.', cause);
	}

	if (cause instanceof DaytonaValidationError && CAPACITY_LIMIT_PATTERN.test(cause.message)) {
		const detail = cause.message
			.split('\n')
			.map((line) => line.trim())
			.find(Boolean);

		const summary = detail
			? `Daytona sandbox capacity reached (${detail}) — wait for idle sandboxes to stop or raise the Daytona tier limit.`
			: 'Daytona sandbox capacity reached — wait for idle sandboxes to stop or raise the Daytona tier limit.';

		throw new SandboxCapacityError(summary, cause);
	}

	throw cause;
}

async function applyContainerIdlePolicy(sandbox: DaytonaSandboxLike): Promise<void> {
	if (sandbox.autoStopInterval === CONTAINER_AUTO_STOP_MINUTES) return;
	await sandbox.setAutostopInterval?.(CONTAINER_AUTO_STOP_MINUTES);
}

async function startConversationSandbox(
	sandbox: DaytonaSandboxLike,
): Promise<{ sandbox: DaytonaSandboxLike; started: boolean }> {
	await sandbox.refreshData();
	assertContainer(sandbox);

	let started = false;

	if (sandbox.state === SandboxState.STARTING && sandbox.waitUntilStarted) {
		await sandbox.waitUntilStarted(180);
		await sandbox.refreshData();
		started = true;
	} else if (sandbox.state === SandboxState.STOPPING && sandbox.waitUntilStopped) {
		await sandbox.waitUntilStopped(60);
		await sandbox.refreshData();
	}

	if (sandbox.state === SandboxState.STARTED) {
		await applyContainerIdlePolicy(sandbox);

		return { sandbox, started };
	}

	if (sandbox.state === SandboxState.STOPPED || sandbox.state === SandboxState.ARCHIVED) {
		try {
			await sandbox.start(180);
		} catch (error) {
			rethrowSandboxCapacityError(error);
		}

		await applyContainerIdlePolicy(sandbox);

		return { sandbox, started: true };
	}

	throw new Error(
		`[slack-agent] Daytona sandbox ${sandbox.id} cannot be attached from state ${sandbox.state ?? 'unknown'}`,
	);
}

export async function createContainerSandbox(
	client: DaytonaClientLike,
	args: { conversationId: string },
): Promise<DaytonaSandboxLike> {
	const name = await sandboxNameForConversation(args.conversationId);
	const existing = await findConversationSandbox(client, { ...args, name });

	if (existing) return (await startConversationSandbox(existing)).sandbox;

	await ensureContainerSnapshot(client);

	let sandbox: DaytonaSandboxLike;

	try {
		sandbox = await client.create(
			{
				name,
				snapshot: CONTAINER_SNAPSHOT_NAME,
				language: 'typescript',
				autoStopInterval: CONTAINER_AUTO_STOP_MINUTES,
				autoPauseInterval: 0,
				autoArchiveInterval: CONTAINER_AUTO_ARCHIVE_MINUTES,
				autoDeleteInterval: -1,
				ephemeral: false,
				labels: { flueConversationId: args.conversationId },
			},
			{ timeout: 180 },
		);
	} catch (error) {
		rethrowSandboxCapacityError(error);
	}

	try {
		assertContainer(sandbox);
	} catch (error) {
		await sandbox.delete?.(60, true);
		throw error;
	}

	return sandbox;
}

/**
 * Create a Flue sandbox factory from an initialized Daytona sandbox.
 * The application owns the sandbox lifecycle; Flue wraps it for agent use.
 */
export function daytona(
	sandbox: DaytonaSandboxLike,
	options?: DaytonaAdapterOptions,
): SandboxFactory {
	return {
		async createSandbox(): Promise<Sandbox> {
			const sandboxCwd = options?.cwd ?? '/workspace';
			const driver = new DaytonaSandboxDriver(sandbox);

			return sandboxFromDriver(driver, sandboxCwd);
		},
	};
}
