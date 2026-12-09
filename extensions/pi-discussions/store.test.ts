import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile, mkdir, symlink, stat, readdir, link } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { jiti, settle } from "./test-support.ts";
const { DiscussionStore } = await jiti.import("./store.ts");
const message = (body = "входящее", author = "human", incoming = true) => ({ id: "m1", body, author, incoming });
const source = { externalKey: "synthetic:repo:pr:root", kind: "synthetic", resolved: false };
async function fixture(t: any) {
  const dir = await mkdtemp(join(tmpdir(), "pi-discussions-store-"));
  const store = new DiscussionStore(dir);
  t.after(async () => { store.stop(); await rm(dir, { recursive: true, force: true }); });
  return { dir, store, root: join(dir, ".pi/discussions") };
}
test("empty start/read creates no files; create roundtrips with private atomic files and restart", async (t) => {
  const { dir, store, root } = await fixture(t);
  await store.start();
  assert.deepEqual(await readdir(dir), []);
  const topic = await store.create("Локальная тема", "Описание");
  assert.equal((await stat(join(root, `${topic.id}.json`))).mode & 0o777, 0o600);
  const fresh = new DiscussionStore(dir);
  assert.deepEqual(await fresh.read(topic.id), topic);
  assert.deepEqual((await fresh.all()).map((x: any) => x.id), [topic.id]);
  assert.equal((await readdir(root)).some((x) => x.startsWith(".tmp-")), false);
});
test("ingest dedup, edits, unread, human-only reopen, and resolve independence survive restart", async (t) => {
  const { store, dir } = await fixture(t);
  let topic = await store.ingest(source, [message()]);
  assert.equal(topic.unread, true);
  assert.equal(topic.inbox.length, 1);
  const initial = structuredClone(topic);
  assert.deepEqual(await store.ingest(source, [message()]), initial);
  await store.update(topic.id, { status: "done", unread: false });
  topic = await store.ingest({ ...source, resolved: true, lifecycle: "merged" }, [message()]);
  assert.equal(topic.status, "done"); assert.equal(topic.unread, false);
  topic = await store.ingest(source, [message("свой ответ", "self")]);
  assert.equal(topic.status, "done"); assert.equal(topic.inbox.length, 1);
  topic = await store.ingest(source, [message("служебное", "service")]);
  assert.equal(topic.status, "done");
  topic = await store.ingest(source, [message("исходящее", "human", false)]);
  assert.equal(topic.status, "done");
  topic = await store.ingest({ ...source, resolved: true }, [message("изменённое человеческое")]);
  assert.equal(topic.status, "open"); assert.equal(topic.unread, true); assert.equal(topic.inbox.length, 2);
  assert.equal(topic.sources[0].resolved, true);
  assert.equal(topic.sources[0].messages.length, 1);
  assert.deepEqual(await new DiscussionStore(dir).read(topic.id), topic);
  await store.update(topic.id, { status: "deferred", unread: false });
  topic = await store.ingest(source, [{ ...message("новое"), id: "m2" }]);
  assert.equal(topic.status, "deferred"); assert.equal(topic.unread, true);
});
test("message preview keeps read replies and unread markers across restart and merge", async (t) => {
  const { store, dir } = await fixture(t);
  const otherSource = { ...source, externalKey: "another-thread" };
  const first = await store.ingest(source, [message("уже прочитано")]);
  await store.markRead(first.id);
  assert.deepEqual(store.messages(first.id), [{ body: "уже прочитано", unread: false }]);
  const second = await store.ingest(otherSource, [message("из другого треда")]);
  await store.merge(first.id, second.id, undefined, true);
  assert.deepEqual(store.messages(first.id), [
    { body: "уже прочитано", unread: false }, { body: "из другого треда", unread: true },
  ]);
  await store.ingest(source, [message("первая правка")]);
  await store.ingest(source, [message("последняя правка")]);
  const restarted = new DiscussionStore(dir);
  assert.equal((await restarted.read(first.id)).inbox.length, 4);
  assert.deepEqual(restarted.messages(first.id), [
    { body: "последняя правка", unread: true }, { body: "из другого треда", unread: true },
  ]);
  await restarted.markRead(first.id);
  await restarted.ingest(source, [{ ...message("свежее"), id: "m2" }]);
  assert.deepEqual(restarted.messages(first.id), [
    { body: "последняя правка", unread: false }, { body: "свежее", unread: true }, { body: "из другого треда", unread: false },
  ]);
});

test("same-process stores serialize concurrent updates without losing messages", async (t) => {
  const { store, dir } = await fixture(t);
  const peer = new DiscussionStore(dir);
  await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? peer : store).ingest(source, [{ ...message(`body ${i}`), id: `m${i}` }])));
  const topics = await store.all();
  assert.equal(topics.length, 1); assert.equal(topics[0].sources[0].messages.length, 20);
});
test("merge preserves sources/messages/events/sessions, requires confirmation/primary, redirects late ingest", async (t) => {
  const { store, root, dir } = await fixture(t);
  const a = await store.ingest(source, [message("A")]);
  const bSource = { ...source, externalKey: "synthetic:B" };
  const b = await store.ingest(bSource, [message("B")]);
  await store.bind(a.id, { sessionFile: join(dir, "A.jsonl"), sessionId: "A", role: "primary" });
  await store.bind(b.id, { sessionFile: join(dir, "B.jsonl"), sessionId: "B", role: "primary" });
  await store.suggest(a.id, b.id, "одна проблема");
  assert.equal((await store.all()).length, 2);
  await assert.rejects(store.merge(a.id, b.id, undefined, false), /confirmed/);
  await assert.rejects(store.merge(a.id, b.id, undefined, true), /основную/);
  const merged = await store.merge(a.id, b.id, join(dir, "B.jsonl"), true);
  assert.equal(merged.sources.length, 2); assert.equal(merged.inbox.length, 2);
  assert.deepEqual(merged.sessions.map((s: any) => s.role), ["related", "primary"]);
  assert.equal((await store.all()).length, 1);
  assert.equal((await store.read(b.id)).id, a.id);
  assert.equal(JSON.parse(await readFile(join(root, `${b.id}.json`), "utf8")).redirectTo, a.id);
  const late = await store.ingest(bSource, [{ ...message("late"), id: "m2" }], { topicId: b.id });
  assert.equal(late.id, a.id); assert.equal(late.inbox.length, 3);
  assert.equal((await store.binding(join(dir, "B.jsonl"), "B")).topic.id, a.id);
  assert.equal(await store.binding(join(dir, "B.jsonl"), "wrong"), undefined);
});
test("merge journal completes an interrupted two-file rename before duplicate-source validation", async (t) => {
  const { store, root, dir } = await fixture(t);
  const a = await store.ingest(source, [message("A")]);
  const b = await store.ingest({ ...source, externalKey: "B" }, [message("B")]);
  const originalB = await readFile(join(root, `${b.id}.json`), "utf8");
  const merged = await store.merge(a.id, b.id, undefined, true);
  const alias = JSON.parse(await readFile(join(root, `${b.id}.json`), "utf8"));
  await writeFile(join(root, `${b.id}.json`), originalB);
  await writeFile(join(root, ".merge-journal"), JSON.stringify({ version: 1, target: merged, alias }));
  const restarted = new DiscussionStore(dir);
  assert.equal((await restarted.all()).length, 1);
  assert.equal((await restarted.read(b.id)).id, a.id);
  assert.equal((await readdir(root)).includes(".merge-journal"), false);
});
for (const variant of ["invalid JSON", "version", "schema", "id mismatch", "symlink", "hardlink"] as const) {
  test(`corrupt/unsafe ${variant} blocks reads and mutations without overwriting`, async (t) => {
    const { store, root, dir } = await fixture(t);
    const topic = await store.create("safe"), path = join(root, `${topic.id}.json`);
    if (variant === "symlink" || variant === "hardlink") {
      await rm(path); const outside = join(dir, "outside"); await writeFile(outside, JSON.stringify(topic));
      if (variant === "symlink") await symlink(outside, path); else await link(outside, path);
    } else {
      const data = structuredClone(topic);
      if (variant === "version") data.version = 99;
      if (variant === "schema") data.status = "broken";
      if (variant === "id mismatch") data.id = "d_other";
      await writeFile(path, variant === "invalid JSON" ? "{" : JSON.stringify(data));
    }
    const before = await readFile(path, "utf8");
    await assert.rejects(store.all());
    await assert.rejects(store.create("must not be written"));
    assert.equal(await readFile(path, "utf8"), before);
    assert.equal(store.list()[0].id, "store-error");
  });
}
test("IDs, source ownership, symlink directories and alias cycles fail closed", async (t) => {
  const { store, root, dir } = await fixture(t);
  for (const id of ["../escape", "/tmp/x", "d_../../evil", "", "d_%2f"]) await assert.rejects(store.read(id));
  const a = await store.ingest(source, []), b = await store.create("B");
  await assert.rejects(store.ingest(source, [], { topicId: b.id }), /другой теме/);
  await writeFile(join(root, `${a.id}.json`), JSON.stringify({ ...a, redirectTo: a.id, sources: [], inbox: [], sessions: [], suggestions: [] }));
  await assert.rejects(store.all(), /Цикл/);
  await rm(join(dir, ".pi"), { recursive: true });
  const elsewhere = await mkdtemp(join(tmpdir(), "pi-discussions-outside-"));
  t.after(() => rm(elsewhere, { recursive: true, force: true }));
  await symlink(elsewhere, join(dir, ".pi"));
  await assert.rejects(store.create("blocked"), /symlink/);
  assert.deepEqual(await readdir(elsewhere), []);
});
test("filesystem refresh discovers peer writes and stops its resources on shutdown", async (t) => {
  const { store, dir } = await fixture(t);
  await store.start();
  let updates = 0;
  const unsubscribe = store.subscribe(() => updates++);
  const peer = new DiscussionStore(dir);
  const topic = await peer.create("peer");
  // Missing-store startup is covered by the safe refresh timer; no directory creation or source poller.
  const deadline = Date.now() + 4000;
  while (!store.list().some((x: any) => x.id === topic.id) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  assert.equal(store.list()[0].id, topic.id); assert.ok(updates > 0);
  store.stop(); unsubscribe();
  assert.equal(store.watcher, undefined); assert.equal(store.refreshTimer, undefined);
  await settle();
});
