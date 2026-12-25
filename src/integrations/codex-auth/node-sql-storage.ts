import type { SqlStorage } from 'cloudflare:workers';
import { DatabaseSync } from 'node:sqlite';
import * as v from 'valibot';
import type { CodexAuthStorage, LoginAlarm } from './codex-auth.ts';
import { type CredentialRecords, DurableCredentialStore } from './durable-credential-store.ts';
import { sqlPendingLogin } from './pending-login.ts';
import { sqlCredentialRecords } from './sql-credential-records.ts';

// Test support: Node's SQLite behind the Durable Object `SqlStorage` type.

// `CodexAuth` tables hold only text and integers, so values pass straight through.
const sqlValueSchema = v.union([v.string(), v.number(), v.null()]);

export function nodeSqlStorage(db: DatabaseSync): SqlStorage {
	return {
		exec(query, ...bindings) {
			const statement = db.prepare(query);
			const params = bindings.map((value) => v.parse(sqlValueSchema, value));

			if (statement.columns().length === 0) {
				statement.run(...params);

				return { toArray: () => [] };
			}

			const rows = statement
				.all(...params)
				.map((row) =>
					Object.fromEntries(
						Object.entries(row).map(([column, value]) => [column, v.parse(sqlValueSchema, value)]),
					),
				);

			return { toArray: () => rows };
		},
	};
}

export class RecordingAlarm implements LoginAlarm {
	at: number | undefined;

	async set(at: number): Promise<void> {
		this.at = at;
	}

	async clear(): Promise<void> {
		this.at = undefined;
	}
}

export type TestStorage = CodexAuthStorage & { alarm: RecordingAlarm };

export function testStorage(db = new DatabaseSync(':memory:')): TestStorage {
	const sql = nodeSqlStorage(db);

	return {
		credentials: sqlCredentialRecords(sql),
		pendingLogin: sqlPendingLogin(sql),
		alarm: new RecordingAlarm(),
	};
}

export async function seedCodexCredential(
	records: CredentialRecords,
	key: string | undefined,
	credential: { access: string; refresh: string; expires: number; accountId: string },
): Promise<void> {
	await new DurableCredentialStore(records, key).modify('openai-codex', async () => ({
		type: 'oauth',
		...credential,
	}));
}
