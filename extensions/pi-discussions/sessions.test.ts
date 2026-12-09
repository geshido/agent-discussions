import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { jiti, agentDist } from "./test-support.ts";
const { SessionManager } = await jiti.import(join(agentDist, "core/session-manager.js"));
const { DiscussionStore } = await jiti.import("./store.ts");
const { DiscussionSessions, nativeFork } = await jiti.import("./sessions.ts");
const { discussionContext, INCOMING_TYPE } = await jiti.import("./context.ts");
const env = { REX_BLOCK: "block:parent", REX_SERVER: "unix:///test" };
async function fixture(t: any, persisted = true) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-discussions-session-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const live = SessionManager.create(cwd, cwd);
  live.appendModelChange("synthetic", "model"); live.appendThinkingLevelChange("high");
  if (persisted) live.appendMessage({ role: "user", content: "native existing context", timestamp: Date.now() });
  const ctx = { mode: "tui", cwd, sessionManager: live, isIdle: () => true, ui: { notify() {} } };
  const store = new DiscussionStore(cwd);
  const topic = await store.create("Обсуждение $(literal) @title");
  const source = { kind: "test", externalKey: "test-thread" };
  const receive = (id: string) => store.ingest(source, [{ id, body: "Incoming comment", author: "human", incoming: true }], { topicId: topic.id });
  return { cwd, live, ctx, store, topic, receive };
}
for (const persisted of [false, true]) test(`native ${persisted ? "stable" : "fresh in-memory"} fork preserves source and opens plain Pi without LLM prompt`, async (t) => {
  const f = await fixture(t, persisted);
  const stable = f.live.getLeafId();
  const entries = JSON.stringify(f.live.getEntries());
  const calls: any[] = [];
  const service = new DiscussionSessions({ exec: async (program: string, args: string[]) => {
    calls.push({ program, args });
    return { code: 0, stderr: "", stdout: args.includes("size") ? '{"columns":160}' : '{"block_ids":["block:child"]}' };
  } }, f.store, { env, pid: 10, alive: () => false, fork: nativeFork });
  service.checkpoint(f.ctx);
  if (persisted) { service.beforeRun(f.ctx); f.live.appendMessage({ role: "user", content: "unfinished", timestamp: Date.now() }); f.ctx.isIdle = () => false; }
  const currentEntries = JSON.stringify(f.live.getEntries());
  const disk = await readFile(f.live.getSessionFile(), "utf8").catch(() => undefined);
  await f.receive("first");
  await f.store.update(f.topic.id, { status: "deferred", summary: "Проверить обработку таймаута" });
  await service.open(f.topic.id, f.ctx);
  const topic = await f.store.read(f.topic.id), binding = topic.sessions[0];
  assert.equal(topic.unread, false, "opening a new pane marks the topic read");
  assert.equal(topic.status, "deferred");
  assert.equal(topic.inbox.length, 1, "opening does not discard incoming context");
  const fork = SessionManager.open(binding.sessionFile);
  const seed = fork.getLeafEntry();
  assert.equal(seed.type, "custom_message");
  assert.equal(seed.customType, INCOMING_TYPE);
  assert.equal(seed.parentId, stable);
  assert.equal(seed.display, true);
  const content = JSON.parse(seed.content);
  assert.equal(content.title, topic.title);
  assert.equal(content.summary, topic.summary);
  assert.equal(content.incoming[0].body, "Incoming comment");
  assert.equal(seed.details.sessionFile, binding.sessionFile);
  assert.ok(fork.buildSessionContext().messages.some((message: any) =>
    message.role === "custom" && message.content === seed.content), "seed is already in Pi model context");

  await f.receive("after-opening");
  const update = await discussionContext(f.store, { messageType: "user", systemPrompt: "" }, { ...f.ctx, sessionManager: fork });
  assert.deepEqual(JSON.parse(update.message.content).incoming.map((m: any) => m.messageId), ["after-opening"]);
  assert.equal(fork.getHeader().parentSession, f.live.getSessionFile());
  assert.notEqual(fork.getSessionId(), f.live.getSessionId());
  assert.equal((await stat(binding.sessionFile)).mode & 0o777, 0o600);
  assert.equal(JSON.stringify(f.live.getEntries()), currentEntries);
  assert.equal(await readFile(f.live.getSessionFile(), "utf8").catch(() => undefined), disk);
  if (!persisted) assert.equal(currentEntries, entries);
  assert.deepEqual(calls[0].args, ["--autostart=false", "block", "call", "-s", env.REX_BLOCK, "-b", env.REX_BLOCK, "size"]);
  const split = calls.find((c) => c.args.includes("split"));
  assert.deepEqual(split.args.slice(0, 6), ["--autostart=false", "split", "-s", env.REX_BLOCK, "-b", env.REX_BLOCK]);
  assert.deepEqual(split.args.slice(split.args.indexOf("--")), ["--", "pi", "--session", binding.sessionFile, "--name", f.topic.title]);
  assert.ok(split.args.includes("--shell=none"));
  assert.ok(split.args.includes("--focus=true"), "new Rex pane takes focus");
  assert.equal(split.args[split.args.indexOf("--label") + 1], `Тема: ${f.topic.title} · ${f.topic.id.slice(2, 10)}`);
  assert.equal(calls.length, 2);
});

for (const afterBookmark of [false, true]) test(`native fork accepts ${afterBookmark ? "message after bookmark" : "label checkpoint"} and preserves labels/source`, async (t) => {
  const f = await fixture(t);
  const user = f.live.getLeafId();
  f.live.appendLabelChange(user, "bookmark");
  if (afterBookmark) f.live.appendMessage({ role: "user", content: "after bookmark", timestamp: Date.now() });
  const selected = f.live.getLeafId(), entries = JSON.stringify(f.live.getEntries());
  const disk = await readFile(f.live.getSessionFile(), "utf8");
  const fork = await nativeFork(f.ctx, selected), branched = SessionManager.open(fork.sessionFile);
  assert.equal(branched.getLabel(user), "bookmark");
  assert.notEqual(branched.getLeafId(), selected, "native label recreation changes the final leaf");
  assert.deepEqual(branched.getBranch().filter((e: any) => e.type !== "label").map((e: any) => e.id), f.live.getBranch(selected).filter((e: any) => e.type !== "label").map((e: any) => e.id));
  assert.equal(branched.getBranch().length, branched.getEntries().length, "re-chained branch has no orphaned labels/messages");
  assert.equal(JSON.stringify(f.live.getEntries()), entries);
  assert.equal(f.live.getLeafId(), selected);
  assert.equal(await readFile(f.live.getSessionFile(), "utf8"), disk);
});

test("topic fork strips inherited packets and preserves kept chat, edits and bookmarks", async (t) => {
  const f = await fixture(t);
  const own = await f.receive("target");
  const inherited = f.live.appendCustomMessageEntry(INCOMING_TYPE, "foreign comments", true, {});
  f.live.appendLabelChange(inherited, "foreign bookmark");
  f.live.appendContextEdit(inherited, { content: "foreign edit" });
  const native = f.live.appendMessage({ role: "user", content: "kept chat", timestamp: Date.now() });
  f.live.appendContextEdit(native, { content: "edited kept chat" });
  f.live.appendLabelChange(native, "keep bookmark");
  f.live.appendCompaction("ordinary summary", inherited, 100);
  // Include a removed leaf in the selected checkpoint as well as a removed compaction anchor.
  const checkpoint = f.live.appendCustomMessageEntry(INCOMING_TYPE, "foreign leaf", true, {});
  const parent = await readFile(f.live.getSessionFile(), "utf8");
  const { sessionFile, sessionId } = await nativeFork(f.ctx, checkpoint, own);
  const fork = SessionManager.open(sessionFile);
  const entries = fork.getBranch();
  assert.equal(entries.length, fork.getEntries().length);
  assert.ok(!entries.some((e: any) => e.id === inherited || e.id === checkpoint || e.targetId === inherited));
  assert.equal(entries.find((e: any) => e.type === "compaction").firstKeptEntryId, native);
  assert.equal(fork.getLabel(native), "keep bookmark");
  const messages = fork.buildSessionContext().messages;
  assert.ok(messages.some((message: any) => message.role === "user" && message.content === "edited kept chat"));
  const packets = messages.filter((message: any) => message.role === "custom" && message.customType === INCOMING_TYPE);
  assert.equal(packets.length, 1);
  assert.equal(JSON.parse(packets[0].content).incoming[0].messageId, "target");
  assert.equal(fork.getSessionId(), sessionId);
  assert.equal(f.live.getLeafId(), checkpoint);
  assert.equal(await readFile(f.live.getSessionFile(), "utf8"), parent);
});

test("registered exact child PID + backend process permits focus; dead process resumes same file", async (t) => {
  const f = await fixture(t);
  let alive = true, splits = 0, forks = 0;
  const calls: string[][] = [];
  const pi = { exec: async (_program: string, args: string[]) => {
    calls.push(args);
    if (args.includes("size")) return { code: 0, stderr: "", stdout: '{"columns":80}' };
    if (args.includes("process")) return { code: 0, stderr: "", stdout: JSON.stringify({ last_exit: null, child: { pid: 100, cwd: f.cwd, argv0: "login" }, foreground: { pid: 200, cwd: f.cwd, argv0: "pi" }, ancestors: [{ pid: 200, cwd: f.cwd, argv0: "pi" }] }) };
    if (args.includes("split")) { splits++; return { code: 0, stderr: "", stdout: `{"block_ids":["block:child${splits}"]}` }; }
    return { code: 0, stderr: "", stdout: "{}" };
  } };
  const dependencies = { env, pid: 100, alive: () => alive, fork: async (...args: Parameters<typeof nativeFork>) => { forks++; return nativeFork(...args); } };
  const service = new DiscussionSessions(pi, f.store, dependencies);
  await service.open(f.topic.id, f.ctx);
  const binding = (await f.store.read(f.topic.id)).sessions[0];
  await service.register(f.ctx); // same cwd/env is not a topic binding
  assert.equal((await f.store.read(f.topic.id)).sessions[0].launch.pid, undefined);
  const child = new DiscussionSessions(pi, f.store, { ...dependencies, pid: 200, env: { ...env, REX_BLOCK: "block:child1", REX_SESSION: "session:stale" } });
  const childCtx = { ...f.ctx, sessionManager: SessionManager.open(binding.sessionFile) };
  await child.register(childCtx);
  const imposter = new DiscussionSessions(pi, f.store, { ...dependencies, pid: 300 });
  await assert.rejects(imposter.register(childCtx), /другом живом Pi/);
  assert.equal((await f.receive("focus")).unread, true);
  await service.open(f.topic.id, f.ctx);
  assert.equal((await f.store.read(f.topic.id)).unread, false, "focusing a live pane marks the topic read");
  assert.equal(splits, 1); assert.equal(forks, 1);
  assert.equal((await f.store.read(f.topic.id)).sessions[0].launch.session, undefined);
  assert.deepEqual(calls.slice(-2), [
    ["--autostart=false", "block", "call", "-s", "block:child1", "-b", "block:child1", "process"],
    ["--autostart=false", "focus", "-s", "block:child1", "block:child1"],
  ]);
  const readRevision = (await f.store.read(f.topic.id)).revision;
  await service.open(f.topic.id, f.ctx);
  assert.equal((await f.store.read(f.topic.id)).revision, readRevision, "focusing a read topic does not rewrite it");
  assert.equal((await f.receive("resume")).unread, true);
  alive = false;
  await service.open(f.topic.id, f.ctx);
  assert.equal((await f.store.read(f.topic.id)).unread, false, "resuming in a new pane marks the topic read");
  assert.equal(splits, 2); assert.equal(forks, 1);
  const resumed = calls.filter((a) => a.includes("split")).at(-1)!;
  assert.equal(resumed[resumed.indexOf("--session") + 1], binding.sessionFile);
  assert.ok(resumed.includes("--focus=true"), "resumed Rex pane takes focus");
  const replay = SessionManager.open(binding.sessionFile).getBranch();
  assert.equal(replay.filter((entry: any) => entry.customType === INCOMING_TYPE).length, 1, "resuming does not add a second seed");
});
test("uncertain split is never retried and its native fork is retained", async (t) => {
  const f = await fixture(t); let splits = 0;
  const service = new DiscussionSessions({ exec: async (_p: string, a: string[]) => {
    if (a.includes("size")) return { code: 0, stderr: "", stdout: '{"columns":160}' };
    splits++; return { code: 1, stderr: "timeout after possible split", stdout: "" };
  } }, f.store, { env, pid: 1, alive: () => false, fork: nativeFork });
  await f.receive("failed-split");
  await assert.rejects(service.open(f.topic.id, f.ctx), /Повторный split/);
  const topic = await f.store.read(f.topic.id);
  assert.equal(topic.unread, true, "failed split keeps unread");
  const binding = topic.sessions[0];
  assert.equal(binding.launch.state, "uncertain");
  assert.ok(await stat(binding.sessionFile));
  await assert.rejects(service.open(f.topic.id, f.ctx), /не подтверждён/);
  assert.equal(splits, 1);
});
test("geometry failure before split keeps fork available for a later successful resume", async (t) => {
  const f = await fixture(t); let valid = false, forks = 0;
  const service = new DiscussionSessions({ exec: async (_p: string, a: string[]) => ({ code: 0, stderr: "", stdout: a.includes("size") ? valid ? '{"columns":160}' : '{}' : '{"block_ids":["block:child"]}' }) }, f.store,
    { env, pid: 1, alive: () => false, fork: async (...a: Parameters<typeof nativeFork>) => { forks++; return nativeFork(...a); } });
  await assert.rejects(service.open(f.topic.id, f.ctx), /ширину/);
  valid = true;
  await service.open(f.topic.id, f.ctx);
  assert.equal(forks, 1);
});
test("wrong/reused pane with a live registered PID, mismatched header and remote/headless all fail closed", async (t) => {
  const f = await fixture(t);
  const fork = await nativeFork(f.ctx, f.live.getLeafId());
  await f.store.bind(f.topic.id, { ...fork, role: "primary", launch: { state: "running", backend: "rex", token: "t", session: "session:test", pane: "block:reused", pid: 22 } });
  let splits = 0;
  const service = new DiscussionSessions({ exec: async (_p: string, a: string[]) => {
    if (a.includes("split")) splits++;
    return { code: 0, stderr: "", stdout: JSON.stringify({ last_exit: null, foreground: { pid: 999, cwd: f.cwd, argv0: "pi" } }) };
  } }, f.store, { env, pid: 1, alive: () => true, fork: nativeFork });
  await f.receive("failed-focus");
  await assert.rejects(service.open(f.topic.id, f.ctx), /не подтверждает/);
  assert.equal((await f.store.read(f.topic.id)).unread, true, "failed focus keeps unread");
  assert.equal(splits, 0);
  await f.store.changeBinding(f.topic.id, fork.sessionFile, (b: any) => { b.sessionId = "wrong"; });
  await assert.rejects(service.open(f.topic.id, f.ctx), /не совпадает/);
  await assert.rejects(service.open(f.topic.id, { ...f.ctx, mode: "rpc" }), /TUI/);
  const remote = new DiscussionSessions({}, f.store, { env: { ...env, REX_SERVER: "tcp://remote" }, pid: 1, alive: () => false, fork: nativeFork });
  await assert.rejects(remote.open(f.topic.id, f.ctx), /локальный/);
  const noBlock = new DiscussionSessions({}, f.store, { env: { REX_SESSION: "session:test" }, pid: 1, alive: () => false, fork: nativeFork });
  await assert.rejects(noBlock.open(f.topic.id, f.ctx), /TUI внутри локального Rex или Herdr/);
});
test("clean shutdown and session replacement release a same-PID old occupant registration", async (t) => {
  const f = await fixture(t);
  const fork = await nativeFork(f.ctx, f.live.getLeafId());
  const binding = { ...fork, role: "primary", launch: { state: "running", backend: "rex", token: "token", session: "session:test", pane: "block:child", pid: 200 } };
  await f.store.bind(f.topic.id, binding);
  const service = new DiscussionSessions({}, f.store, { env, pid: 200, alive: () => true, fork: nativeFork });
  const childCtx = { ...f.ctx, sessionManager: SessionManager.open(fork.sessionFile) };
  await service.release(childCtx);
  assert.equal((await f.store.read(f.topic.id)).sessions[0].launch, undefined);
  await f.store.bind(f.topic.id, binding);
  await service.register(f.ctx); // same PID has switched to unbound source session
  assert.equal((await f.store.read(f.topic.id)).sessions[0].launch, undefined);
});
test("shutdown during read-only geometry lookup prevents a late split and retains the fork", async (t) => {
  const f = await fixture(t); let release!: (value: any) => void, started!: () => void, splits = 0;
  const waiting = new Promise<void>((resolve) => { started = resolve; });
  const service = new DiscussionSessions({ exec: async (_p: string, args: string[]) => {
    if (args.includes("size")) { started(); return new Promise((resolve) => { release = resolve; }); }
    splits++; return { code: 0, stderr: "", stdout: '{"block_ids":["block:child"]}' };
  } }, f.store, { env, pid: 1, alive: () => false, fork: nativeFork });
  const opening = service.open(f.topic.id, f.ctx);
  await waiting; service.stop(); release({ code: 0, stderr: "", stdout: '{"columns":160}' });
  await assert.rejects(opening, /закрывается/);
  assert.equal(splits, 0);
  const binding = (await f.store.read(f.topic.id)).sessions[0];
  assert.equal(binding.launch, undefined); assert.ok(await stat(binding.sessionFile));
});

test("Herdr uses checked sibling helper-pattern without prompting and refuses unverified live identity", async (t) => {
  const f = await fixture(t); const calls: string[][] = [];
  const dependencies = { env: { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1" }, pid: 1, alive: () => true, fork: nativeFork };
  const service = new DiscussionSessions({ exec: async (_p: string, a: string[]) => {
    calls.push(a);
    const stdout = a.includes("layout") ? '{"result":{"layout":{"panes":[{"pane_id":"w1:p1","rect":{"width":160}}]}}}' : a.includes("split") ? '{"result":{"pane":{"pane_id":"w1:p2"}}}' : '{}';
    return { code: 0, stderr: "", stdout };
  } }, f.store, dependencies);
  await service.open(f.topic.id, f.ctx);
  assert.deepEqual(calls.find((a) => a[1] === "split"), ["pane", "split", "--pane", "w1:p1", "--direction", "right", "--cwd", f.cwd], "Herdr split uses default focus");
  const start = calls.find((a) => a.includes("start"))!;
  assert.equal(start[0], "agent"); assert.ok(start.includes("--session"));
  assert.equal(calls.some((a) => a.includes("prompt")), false);
  assert.equal(start.at(-2), "--name");
  assert.deepEqual(calls.find((a) => a[1] === "rename"), ["pane", "rename", "w1:p2", `Тема: ${f.topic.title} · ${f.topic.id.slice(2, 10)}`]);
  const binding = (await f.store.read(f.topic.id)).sessions[0];
  await f.store.changeBinding(f.topic.id, binding.sessionFile, (b: any) => { b.launch.pid = 200; b.launch.state = "running"; });
  await assert.rejects(service.open(f.topic.id, f.ctx), /не подтвердил/);
  assert.equal(calls.filter((a) => a.includes("split")).length, 1);
});
