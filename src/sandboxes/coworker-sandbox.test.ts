import { SandboxDiedError, sandboxFromDriver, type SandboxDriver } from '@flue/runtime';
import { describe, expect, test } from 'vitest';
import { coworkerSandbox } from './coworker-sandbox.ts';

function stubDriver(readFile: SandboxDriver['readFile']): SandboxDriver {
	return {
		readFile,
		readFileBuffer: async () => new Uint8Array(),
		writeFile: async () => {},
		stat: async () => ({ isFile: true, isDirectory: false, size: 0, mtime: new Date(0) }),
		readdir: async () => [],
		exists: async () => true,
		mkdir: async () => {},
		rm: async () => {},
		exec: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
	};
}

describe('coworkerSandbox', () => {
	test('reattaches the repo sandbox on the next call after SandboxDiedError', async () => {
		let creations = 0;

		const factory = coworkerSandbox({
			cwd: '/workspace/repo',
			repo: () => 'acme/widgets',
			extraTools: () => [],
			async createRepoSandbox() {
				creations += 1;
				const generation = creations;

				return sandboxFromDriver(
					stubDriver(async () => {
						if (generation === 1) {
							throw new SandboxDiedError({ operation: 'readFile', reason: 'stopped' });
						}

						return `ok-${generation}`;
					}),
					'/workspace/repo',
				);
			},
		});

		const sandbox = await factory.createSandbox({ id: 'conv-1' });

		await expect(sandbox.readFile('README.md')).rejects.toBeInstanceOf(SandboxDiedError);
		const recovered = await sandbox.readFile('README.md');
		expect(recovered).toBe('ok-2');
		expect(creations).toBe(2);
	});
});
