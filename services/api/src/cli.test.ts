// The command that creates the very first owner. Written BEFORE cli.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runCli } from "./cli.js";
import { makeContext } from "./api-test-support.js";

const PASSWORD = "Ledger-Key-77";
function run(argv: string[], env: Record<string, string | undefined> = { LAPCO_OWNER_PASSWORD: PASSWORD }) {
  const m = makeContext();
  const out: string[] = [];
  const errs: string[] = [];
  const code = runCli(argv, { auth: m.auth, env, out: (l) => out.push(l), err: (l) => errs.push(l) });
  return { m, out, errs, code };
}

test("create-owner makes the first owner from the environment password", async () => {
  const r = run(["create-owner", "--username", "Founder", "--name", "The Founder"]);
  assert.equal(await r.code, 0);
  const account = r.m.db.get<{ role: string; display_name: string; username: string }>("SELECT role, display_name, username FROM staff_accounts")!;
  assert.deepEqual([account.role, account.display_name, account.username], ["owner", "The Founder", "founder"]);
  assert.ok((await r.m.auth.signIn({ username: "founder", password: PASSWORD })).token);
  assert.ok(!r.out.join("\n").includes(PASSWORD) && !r.errs.join("\n").includes(PASSWORD));
  assert.match(r.out.join("\n"), /founder/);
});

test("the display name defaults to the username", async () => {
  const r = run(["create-owner", "--username", "founder"]);
  assert.equal(await r.code, 0);
  assert.equal(r.m.db.get<{ display_name: string }>("SELECT display_name FROM staff_accounts")!.display_name, "founder");
});

test("a second owner cannot be created this way", async () => {
  const m = makeContext();
  const io = (out: string[], errs: string[]) => ({ auth: m.auth, env: { LAPCO_OWNER_PASSWORD: PASSWORD } as Record<string, string | undefined>, out: (l: string) => out.push(l), err: (l: string) => errs.push(l) });
  assert.equal(await runCli(["create-owner", "--username", "founder"], io([], [])), 0);
  const errs: string[] = [];
  assert.equal(await runCli(["create-owner", "--username", "second"], { ...io([], errs), env: { LAPCO_OWNER_PASSWORD: "Another-Key-99" } }), 1);
  assert.match(errs.join("\n"), /already exist/i);
  assert.equal(m.db.get<{ c: number }>("SELECT COUNT(*) c FROM staff_accounts")!.c, 1);
});

test("a missing or weak password is refused, and never printed", async () => {
  const none = run(["create-owner", "--username", "founder"], {});
  assert.equal(await none.code, 1);
  assert.match(none.errs.join("\n"), /LAPCO_OWNER_PASSWORD/);
  const weak = run(["create-owner", "--username", "founder"], { LAPCO_OWNER_PASSWORD: "short" });
  assert.equal(await weak.code, 1);
  assert.ok(!weak.out.join("\n").includes("short") && !weak.errs.join("\n").includes("'short'"));
  assert.equal(weak.m.db.get<{ c: number }>("SELECT COUNT(*) c FROM staff_accounts")!.c, 0);
});

test("bad usage exits with code 2 and prints how to use it", async () => {
  for (const argv of [[], ["create-owner"], ["frobnicate"], ["create-owner", "--username"]]) {
    const r = run(argv);
    assert.equal(await r.code, 2, argv.join(" "));
    assert.match(r.errs.join("\n"), /usage/i);
  }
});
