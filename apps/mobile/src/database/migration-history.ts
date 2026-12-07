export function assertSupportedMigrationVersion(
  databaseVersion: number,
  latestBundledVersion: number
): void {
  if (databaseVersion > latestBundledVersion) {
    throw new Error(
      `Database schema version ${databaseVersion} is newer than this app supports (latest bundled migration ${latestBundledVersion}).`
    );
  }
}
