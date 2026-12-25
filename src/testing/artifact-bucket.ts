import type { ArtifactBucket } from '../visuals/artifact-store.ts';

export function memoryBucket(): ArtifactBucket & { keys(): string[] } {
	const objects = new Map<string, { value: Uint8Array; customMetadata: Record<string, string> }>();

	return {
		keys: () => [...objects.keys()],
		async put(key, value, options) {
			objects.set(key, { value, customMetadata: options.customMetadata });

			return { key };
		},
		async get(key) {
			const object = objects.get(key);

			if (!object) return null;

			return {
				arrayBuffer: async () => object.value.slice().buffer,
				customMetadata: object.customMetadata,
			};
		},
	};
}
