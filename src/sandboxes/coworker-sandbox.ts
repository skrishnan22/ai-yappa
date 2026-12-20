/**
 * The one sandbox factory the Coworker mounts (ADR 0025, decision 2).
 *
 * Its `tools` list carries the visual tools in every conversation, because
 * sandbox-factory tools are the Flue path whose results keep image blocks.
 * Without a repository the sandbox is empty and the list holds only the
 * visual tools, so a chat-only conversation gets no file or shell tools and
 * no container.
 *
 * The factory stays mounted for the conversation's life, and Flue only
 * swaps environments when `useSandbox` presence flips. So instead of
 * replacing the empty sandbox when `attach_repo` succeeds mid-run, the
 * sandbox delegates: once `repo()` returns a repository, the next file or
 * shell operation creates (or reattaches) the Daytona sandbox, and the
 * tool list, which Flue rebuilds every turn, gains the standard tools.
 */
import {
	createBashTool,
	createEditTool,
	createGlobTool,
	createGrepTool,
	createReadTool,
	createWriteTool,
	SandboxDiedError,
	sandboxFromDriver,
	type FileStat,
	type Sandbox,
	type SandboxDriver,
	type SandboxFactory,
	type SandboxToolFactory,
} from '@flue/runtime';

type ModelTool = ReturnType<SandboxToolFactory>[number];

const NO_REPOSITORY =
	'No repository is attached to this conversation. Call attach_repo before working with files or the shell.';

export function coworkerSandbox({
	cwd,
	repo,
	createRepoSandbox,
	extraTools,
}: {
	cwd: string;
	/** The conversation's attached repository, read live. */
	repo: () => string | undefined;
	createRepoSandbox: (options: { id: string }) => Promise<Sandbox>;
	/** Tools every conversation gets, with or without a repository. */
	extraTools: () => ModelTool[];
}): SandboxFactory {
	return {
		async createSandbox(options) {
			let repoSandbox: Promise<Sandbox> | undefined;
			const empty = sandboxFromDriver(emptyDriver, cwd);

			const target = async (): Promise<Sandbox> => {
				if (!repo()) return empty;

				if (!repoSandbox) {
					repoSandbox = createRepoSandbox(options);
					// A failed creation is not cached: the next operation tries again.
					repoSandbox.catch(() => {
						repoSandbox = undefined;
					});
				}

				return repoSandbox;
			};

			const run = async <T>(operation: (sandbox: Sandbox) => Promise<T>): Promise<T> => {
				const sandbox = await target();
				const active = repoSandbox;

				try {
					return await operation(sandbox);
				} catch (error) {
					if (error instanceof SandboxDiedError && active && repoSandbox === active) {
						repoSandbox = undefined;
					}

					throw error;
				}
			};

			return sandboxFromDriver(delegatingDriver(run), cwd);
		},
		tools(sandbox) {
			const standard = repo()
				? [
						createReadTool(sandbox),
						createWriteTool(sandbox),
						createEditTool(sandbox),
						createBashTool(sandbox),
						createGrepTool(sandbox),
						createGlobTool(sandbox),
					]
				: [];

			return [...standard, ...extraTools()];
		},
	};
}

function delegatingDriver(
	run: <T>(operation: (sandbox: Sandbox) => Promise<T>) => Promise<T>,
): SandboxDriver {
	return {
		readFile: (path) => run((sandbox) => sandbox.readFile(path)),
		readFileBuffer: (path) => run((sandbox) => sandbox.readFileBuffer(path)),
		writeFile: (path, content) => run((sandbox) => sandbox.writeFile(path, content)),
		stat: (path) => run((sandbox) => sandbox.stat(path)),
		readdir: (path) => run((sandbox) => sandbox.readdir(path)),
		exists: (path) => run((sandbox) => sandbox.exists(path)),
		mkdir: (path, options) => run((sandbox) => sandbox.mkdir(path, options)),
		rm: (path, options) => run((sandbox) => sandbox.rm(path, options)),
		exec: (command, options) => run((sandbox) => sandbox.exec(command, options)),
	};
}

/** No files and no shell. Flue's discovery reads see an empty tree. */
const emptyDriver: SandboxDriver = {
	async readFile(path) {
		throw missing(path);
	},
	async readFileBuffer(path) {
		throw missing(path);
	},
	async writeFile() {
		throw new Error(NO_REPOSITORY);
	},
	async stat(path): Promise<FileStat> {
		throw missing(path);
	},
	async readdir() {
		return [];
	},
	async exists() {
		return false;
	},
	async mkdir() {
		throw new Error(NO_REPOSITORY);
	},
	async rm() {
		throw new Error(NO_REPOSITORY);
	},
	async exec() {
		return { stdout: '', stderr: NO_REPOSITORY, exitCode: 1 };
	},
};

function missing(path: string): Error {
	return Object.assign(new Error(`ENOENT: ${path} (${NO_REPOSITORY})`), { code: 'ENOENT' });
}
