import test from "node:test";
import assert from "node:assert/strict";

import {
  assertSupportedMigrationVersion,
} from "./migration-history.js";

test("accepts a database at the latest bundled migration", () => {
  assert.doesNotThrow(() => assertSupportedMigrationVersion(5, 5));
});

test("accepts a database older than the latest bundled migration", () => {
  assert.doesNotThrow(() => assertSupportedMigrationVersion(3, 5));
});

test("rejects a database newer than the app supports", () => {
  assert.throws(
    () => assertSupportedMigrationVersion(6, 5),
    /newer than this app supports/
  );
});

test("accepts a database with no recorded migrations", () => {
  assert.doesNotThrow(() => assertSupportedMigrationVersion(0, 5));
});
