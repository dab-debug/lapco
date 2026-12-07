import {
  openDatabaseAsync,
  type SQLiteDatabase,
} from "expo-sqlite";
import { migrations } from "./migrations";
import { assertSupportedMigrationVersion } from "./migration-history";

const DATABASE_NAME = "lapco-business-v3.db";

let databasePromise: Promise<SQLiteDatabase> | undefined;

async function applyMigrations(db: SQLiteDatabase): Promise<void> {
  await db.execAsync(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      checksum TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);


  const latestRecorded = await db.getFirstAsync<{
    version: number | null;
  }>("SELECT MAX(version) AS version FROM schema_migrations");

  const latestBundledVersion =
    migrations[migrations.length - 1]?.version ?? 0;

  assertSupportedMigrationVersion(
    latestRecorded?.version ?? 0,
    latestBundledVersion
  );

  for (const migration of migrations) {
    await db.withExclusiveTransactionAsync(async (transaction) => {
      const applied = await transaction.getFirstAsync<{
        version: number;
        name: string;
        checksum: string;
      }>(
        `SELECT version, name, checksum
         FROM schema_migrations
         WHERE version = ?`,
        migration.version
      );

      if (applied) {
        if (
          applied.name !== migration.name ||
          applied.checksum !== migration.checksum
        ) {
          throw new Error(
            `Migration history mismatch at version ${migration.version} (${migration.name}).`
          );
        }
        return;
      }

      const latest = await transaction.getFirstAsync<{
        version: number;
      }>(
        "SELECT MAX(version) AS version FROM schema_migrations"
      );

      const latestVersion = latest?.version ?? 0;

      if (migration.version !== latestVersion + 1) {
        throw new Error(
          `Migration order error: expected version ${latestVersion + 1}, got ${migration.version}.`
        );
      }

      await transaction.execAsync(migration.sql);

      await transaction.runAsync(
        `INSERT INTO schema_migrations (version, name, checksum, applied_at)
         VALUES (?, ?, ?, ?)`,
        migration.version,
        migration.name,
        migration.checksum,
        new Date().toISOString()
      );
    });
  }
}

async function createDatabase(): Promise<SQLiteDatabase> {
  const db = await openDatabaseAsync(DATABASE_NAME);

  try {
    await db.execAsync(`
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
    `);

    const foreignKeys = await db.getFirstAsync<{ foreign_keys: number }>(
      "PRAGMA foreign_keys"
    );

    if (foreignKeys?.foreign_keys !== 1) {
      throw new Error("SQLite foreign-key enforcement could not be enabled.");
    }

    await applyMigrations(db);
    return db;
  } catch (error) {
    await db.closeAsync();
    throw error;
  }
}

/**
 * Returns the one shared application database connection.
 * Concurrent callers share the same initialisation and migration run.
 */
export function getDatabase(): Promise<SQLiteDatabase> {
  if (!databasePromise) {
    databasePromise = createDatabase().catch((error: unknown) => {
      databasePromise = undefined;
      throw error;
    });
  }

  return databasePromise;
}
