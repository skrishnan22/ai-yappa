import { readFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { buildPackagedSkill, parseSkillMarkdown } from '@flue/runtime/internal';
import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
	plugins: [
		{
			// Package skills without the Cloudflare plugin so tests can render agents.
			name: 'package-test-skills',
			enforce: 'pre',
			load(id) {
				if (!id.endsWith('/SKILL.md')) return undefined;
				const content = readFileSync(id, 'utf8');

				const metadata = parseSkillMarkdown(content, {
					directoryName: basename(dirname(id)),
					path: id,
				});

				const packaged = buildPackagedSkill({
					name: metadata.name,
					description: metadata.description,
					files: [{ path: 'SKILL.md', content: new TextEncoder().encode(content) }],
				});

				return `import { createSkillReference } from '@flue/runtime/internal'; export default createSkillReference(${JSON.stringify(packaged)});`;
			},
		},
	],
	test: {
		include: ['src/**/*.test.ts'],
		// Scratch benchmarks (src/__bench*) are local-only and can run for minutes.
		exclude: [...configDefaults.exclude, '**/__bench*/**'],
		// Miniflare and subprocess startup can exceed the 5s default on a busy machine.
		testTimeout: 20_000,
		hookTimeout: 20_000,
		// Leave cores free locally, where other sessions share the machine.
		maxWorkers: process.env.CI ? undefined : 4,
	},
});
