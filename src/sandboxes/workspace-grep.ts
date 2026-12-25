/**
 * Flue's `grep` tool, adjusted for a hydrated repository workspace.
 *
 * Flue runs ripgrep when `rg --version` succeeds in the sandbox and falls
 * back to `grep -rnH`. Either way it buffers the whole output before it keeps
 * 100 lines, so a search that walks `node_modules` can pull hundreds of
 * megabytes into the Worker. The container image ships ripgrep, which skips
 * `.gitignore`d paths. This wrapper keeps Flue's tool and adjusts the command:
 *
 * - ripgrep also searches hidden files (`.github/`, dotfiles), as `grep -r`
 *   did, but never `.git`. A path inside `node_modules` also turns ignore
 *   files off, because the repository's `.gitignore` (`dist/`, say) would
 *   otherwise hide most of a package.
 * - The grep fallback, left on sandboxes built before the image had ripgrep,
 *   skips `node_modules` and `.git` unless the path points into one.
 * - The sandbox is reached before Flue probes for ripgrep. The probe gives
 *   up after 15 seconds and caches `grep` for the sandbox's life, and the
 *   first file or shell call creates and hydrates the sandbox, which takes
 *   longer than that.
 */
import { createGrepTool, type Sandbox } from '@flue/runtime';

type GrepTool = ReturnType<typeof createGrepTool>;

const RG_COMMAND = 'rg --line-number --with-filename --color never ';

const GREP_COMMAND = 'grep -rnH ';

/** Flue ends both commands with `-- '<pattern>' '<path>'`, each shell-quoted. */
const QUOTED_PATH = / -- '(?:[^']|'\\'')*' '((?:[^']|'\\'')*)'$/;

const IN_NODE_MODULES = /(^|\/)node_modules(\/|$)/;

const IN_GIT_DIR = /(^|\/)\.git(\/|$)/;

const ERROR_DETAIL_CHARS = 1_000;

/** Rewrites the search command Flue's grep tool runs. Other commands pass through. */
export function workspaceSearchCommand(command: string): string {
	const match = QUOTED_PATH.exec(command);

	if (!match) return command;

	const [, quotedPath = ''] = match;
	const path = quotedPath.replaceAll(`'\\''`, `'`);
	const inNodeModules = IN_NODE_MODULES.test(path);

	if (command.startsWith(RG_COMMAND)) {
		const ignore = inNodeModules ? ' --no-ignore' : '';

		return `rg --hidden${ignore} --glob '!.git' ${command.slice('rg '.length)}`;
	}

	if (command.startsWith(GREP_COMMAND) && !inNodeModules && !IN_GIT_DIR.test(path)) {
		return `${GREP_COMMAND}--exclude-dir=node_modules --exclude-dir=.git ${command.slice(GREP_COMMAND.length)}`;
	}

	return command;
}

type SearchEnv = { sandbox: Sandbox; reached: boolean };

/**
 * Keyed by the sandbox's `exec`, as Flue keys its ripgrep probe: Flue builds
 * the tool list every turn, and this keeps one probe per sandbox.
 */
const searchEnvs = new WeakMap<Sandbox['exec'], SearchEnv>();

function searchEnvFor(sandbox: Sandbox): SearchEnv {
	// oxlint-disable-next-line typescript/unbound-method -- identity only: Flue keys its probe on this function, and it is never called unbound.
	const key = sandbox.exec;
	const known = searchEnvs.get(key);

	if (known) return known;

	const env: SearchEnv = {
		reached: false,
		sandbox: {
			...sandbox,
			async exec(command, options) {
				const result = await sandbox.exec(workspaceSearchCommand(command), options);

				// The Daytona driver returns no stderr: the command's output,
				// error text included, arrives as stdout. Flue reports only
				// stderr when a search fails, so a regex ripgrep cannot parse
				// would otherwise fail with no reason.
				if (result.exitCode > 1 && !result.stderr) {
					return { ...result, stderr: result.stdout.slice(0, ERROR_DETAIL_CHARS) };
				}

				return result;
			},
		},
	};

	searchEnvs.set(key, env);

	return env;
}

export function createWorkspaceGrepTool(sandbox: Sandbox): GrepTool {
	const env = searchEnvFor(sandbox);
	const tool = createGrepTool(env.sandbox);

	return {
		...tool,
		async execute(toolCallId, params, signal, onUpdate) {
			if (!env.reached) {
				await sandbox.exec('true', { signal });
				env.reached = true;
			}

			return tool.execute(toolCallId, params, signal, onUpdate);
		},
	};
}
