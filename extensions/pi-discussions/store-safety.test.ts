import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, symlink, readFile, writeFile, readdir, stat } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jiti } from "./test-support.ts";
const { DiscussionStore } = await jiti.import("./store.ts");
async function fixture(t: any) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-discussions-safe-"));
  const store = new DiscussionStore(cwd);
  t.after(async () => { store.stop(); await rm(cwd, { recursive: true, force: true }); });
  return { cwd, store, root: join(cwd, ".pi/discussions") };
}
test("symlink store root, corrupt journal and incompatible schema are never replaced", async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.cwd, ".pi"));
  const outside = join(f.cwd, "outside"); await mkdir(outside);
  await symlink(outside, f.root);
  await assert.rejects(f.store.create("blocked"), /symlink/);
  assert.deepEqual(await readdir(outside), []);
  await rm(f.root); await mkdir(f.root);
  const journal = join(f.root, ".merge-journal");
  await writeFile(journal, "{corrupt");
  await assert.rejects(f.store.all()); await assert.rejects(f.store.create("blocked"));
  assert.equal(await readFile(journal, "utf8"), "{corrupt");
});
test("independent filesystem readers only observe complete atomic topic snapshots", async (t) => {
  const f = await fixture(t), topic = await f.store.create("atomic");
  const path = join(f.root, `${topic.id}.json`);
  let active = true, reads = 0;
  const reader = (async () => {
    while (active) { const value = JSON.parse(await readFile(path, "utf8")); assert.equal(value.id, topic.id); reads++; }
  })();
  try { for (let i = 0; i < 20; i++) await f.store.update(topic.id, { summary: "x".repeat(10000) + i }); }
  finally { active = false; await reader; }
  assert.ok(reads > 20);
});
test("interrupted merge with target symlink to store root rejects before nested queue and never self-deadlocks", async (t) => {
  const f = await fixture(t);
  const a = await f.store.create("A"), b = await f.store.create("B");
  const target = await f.store.merge(a.id, b.id, undefined, true);
  const alias = JSON.parse(await readFile(join(f.root, `${b.id}.json`), "utf8"));
  await writeFile(join(f.root, ".merge-journal"), JSON.stringify({ version: 1, target, alias }));
  const targetPath = join(f.root, `${a.id}.json`);
  await rm(targetPath); await symlink(f.store.root, targetPath);
  const bounded = async (operation: Promise<unknown>) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([operation, new Promise((_r, reject) => { timer = setTimeout(() => reject(new Error("queue deadlock timeout")), 1500); })]); }
    finally { clearTimeout(timer); }
  };
  for (let attempt = 0; attempt < 2; attempt++) await assert.rejects(bounded(f.store.refresh()), /Небезопасный.*файл/);
  await rm(targetPath);
  assert.equal((await bounded(f.store.all()) as any[]).length, 1, "queue remains usable after removing unsafe target");
  assert.equal((await f.store.read(b.id)).id, a.id);
});

test("first mutation creates private self-ignoring runtime guard without editing user Git configuration", async (t) => {
  const f = await fixture(t);
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  execFileSync("git", ["init", "--quiet", f.cwd], { env: gitEnv });
  const userIgnore = join(f.cwd, ".gitignore"); await writeFile(userIgnore, "user-existing-rule\n");
  const before = await readdir(f.cwd);
  await f.store.start();
  assert.deepEqual(await readdir(f.cwd), before, "empty read/start creates no runtime files");
  const topic = await f.store.create("Git privacy");
  const guard = join(f.root, ".gitignore");
  assert.equal(await readFile(guard, "utf8"), "*\n");
  assert.equal((await stat(guard)).mode & 0o777, 0o600);
  assert.equal(await readFile(userIgnore, "utf8"), "user-existing-rule\n");
  const files = [`.pi/discussions/${topic.id}.json`, ".pi/discussions/.gitignore"];
  const ignored = execFileSync("git", ["-C", f.cwd, "check-ignore", "--", ...files], { env: gitEnv, encoding: "utf8" }).trim().split("\n");
  assert.deepEqual(ignored, files);
});

test("foreign incompatible guard is preserved with explicit error; compatible existing guard is not rewritten", async (t) => {
  const f = await fixture(t); await mkdir(f.root, { recursive: true });
  const guard = join(f.root, ".gitignore");
  await writeFile(guard, "*.tmp\n", { mode: 0o640 });
  await assert.rejects(f.store.create("blocked"), /guard.*не изменён.*игнор не подтверждён/);
  assert.equal(await readFile(guard, "utf8"), "*.tmp\n");
  assert.deepEqual(await readdir(f.root), [".gitignore"]);
  await writeFile(guard, "*\n");
  const original = await stat(guard);
  await f.store.create("compatible guard");
  const after = await stat(guard);
  assert.equal(after.ino, original.ino); assert.equal(after.mtimeMs, original.mtimeMs);
  assert.equal(after.mode & 0o777, original.mode & 0o777);
});

test("symlink ignore guard is rejected without following or replacing the target", async (t) => {
  const f = await fixture(t); await mkdir(f.root, { recursive: true });
  const outside = join(f.cwd, "outside-guard"); await writeFile(outside, "*\n");
  await symlink(outside, join(f.root, ".gitignore"));
  await assert.rejects(f.store.create("blocked"), /Небезопасный .gitignore guard/);
  assert.equal(await readFile(outside, "utf8"), "*\n");
  assert.deepEqual(await readdir(f.root), [".gitignore"]);
});

test("same-process queue identity is canonical before first mkdir, including cwd aliases", async (t) => {
  const f = await fixture(t);
  const alias = join(f.cwd, "cwd-alias"); await symlink(f.cwd, alias);
  const peer = new DiscussionStore(alias);
  assert.equal(peer.root, f.store.root, "queue key cannot change from lexical to physical path after mkdir");
  await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 ? peer : f.store).ingest({ externalKey: "shared", kind: "test" }, [{ id: `m${i}`, body: `${i}`, author: "human", incoming: true }])));
  assert.equal((await peer.all())[0].sources[0].messages.length, 12);
});

test("shutdown during pending startup cannot schedule a stale watcher or timer", async (t) => {
  const f = await fixture(t);
  let release!: () => void;
  f.store.refresh = () => new Promise<void>((resolve) => { release = resolve; });
  const pending = f.store.start();
  f.store.stop(); release(); await pending;
  assert.equal(f.store.watcher, undefined); assert.equal(f.store.refreshTimer, undefined);
});
