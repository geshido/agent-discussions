import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { jiti, agentDist } from "./test-support.ts";
const { DiscussionStore } = await jiti.import("./store.ts");
const { discussionContext, INCOMING_TYPE, MAX_BATCH_CHARS, MAX_BATCH_EVENTS } = await jiti.import("./context.ts");
const { SessionManager } = await jiti.import(join(agentDist, "core/session-manager.js"));
const event = { messageType: "user", systemPrompt: "native system" };
async function fixture(t: any, count = 20) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-discussions-context-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const store = new DiscussionStore(cwd);
  const manager = SessionManager.create(cwd, cwd);
  manager.appendMessage({ role: "user", content: "native", timestamp: Date.now() });
  const source = { externalKey: "synthetic", kind: "test" };
  const topic = await store.ingest(source, Array.from({ length: count }, (_, i) => ({ id: `m${i}`, body: "inbound ".repeat(400), author: "human", incoming: true })));
  await store.bind(topic.id, { sessionFile: manager.getSessionFile(), sessionId: manager.getSessionId(), role: "primary" });
  const ctx = { cwd, sessionManager: manager };
  const persist = (result: any, target = manager) => target.appendCustomMessageEntry(result.message.customType, result.message.content, result.message.display, result.message.details);
  return { store, manager, ctx, persist, cwd, topic, source };
}
test("bounded persistent incoming batches restore after crash/restart and do not trigger on custom runs", async (t) => {
  const f = await fixture(t);
  const originalEntries = f.manager.getEntries().length;
  const first = await discussionContext(f.store, event, f.ctx);
  assert.ok(first.message.content.length <= MAX_BATCH_CHARS);
  assert.ok(first.message.details.tokens.length <= MAX_BATCH_EVENTS);
  assert.ok(first.message.details.tokens.length > 0);
  assert.equal(f.manager.getEntries().length, originalEntries, "returning a batch does not eagerly ack or append");
  const restart = SessionManager.open(f.manager.getSessionFile());
  const afterCrash = await discussionContext(new DiscussionStore(f.cwd), event, { ...f.ctx, sessionManager: restart });
  assert.deepEqual(afterCrash.message.details.tokens, first.message.details.tokens);
  f.persist(first);
  const reopened = SessionManager.open(f.manager.getSessionFile());
  const next = await discussionContext(new DiscussionStore(f.cwd), event, { ...f.ctx, sessionManager: reopened });
  assert.equal(next.message.details.tokens.some((token: string) => first.message.details.tokens.includes(token)), false);
  let delivered = first.message.details.tokens.length;
  while (true) {
    const result = await discussionContext(f.store, event, f.ctx);
    if (!result.message) break;
    delivered += result.message.details.tokens.length;
    f.persist(result);
  }
  assert.equal(delivered, 20);
  const custom = await discussionContext(f.store, { ...event, messageType: "custom" }, f.ctx);
  assert.equal(custom.message, undefined);
  assert.match(custom.systemPrompt, /отдельного поручения/);
});
test("launch, read and archive changes don't resend an identical topic card", async (t) => {
  const f = await fixture(t, 1);
  f.persist(await discussionContext(f.store, event, f.ctx));
  await f.store.markRead(f.topic.id);
  await f.store.changeBinding(f.topic.id, f.manager.getSessionFile(), (binding: any) => {
    binding.launch = { state: "starting", backend: "rex", token: "synthetic" };
  });
  await f.store.update(f.topic.id, { archived: true });
  const reopened = { ...f.ctx, sessionManager: SessionManager.open(f.manager.getSessionFile()) };
  assert.equal((await discussionContext(f.store, event, reopened)).message, undefined);
  for (const patch of [{ title: "New title" }, { summary: "New description" }, { status: "deferred" }]) {
    await f.store.update(f.topic.id, patch);
    const result = await discussionContext(f.store, event, reopened);
    const card = JSON.parse(result.message.content);
    for (const [key, value] of Object.entries(patch)) assert.equal(card[key], value);
    assert.deepEqual(card.incoming, []);
    f.persist(result, reopened.sessionManager);
    assert.equal((await discussionContext(f.store, event, reopened)).message, undefined);
  }
});

test("inherited packets cannot acknowledge a full event or a partial body in this session", async (t) => {
  const f = await fixture(t, 2);
  const result = await discussionContext(f.store, event, f.ctx);
  const [first, second] = result.message.details.tokens;
  // Both identity components are required, even for tokens already in the canonical inbox.
  const wrongFile = { ...result.message.details, sessionFile: f.manager.getSessionFile() + ".parent", version: 1, tokens: [first], segments: undefined };
  const wrongId = { ...result.message.details, sessionId: "parent", tokens: [], segments: [{ token: second, start: 0, end: 15 }] };
  for (const details of [wrongFile, wrongId]) f.persist({ message: { ...result.message, details } });
  const next = await discussionContext(f.store, event, f.ctx);
  assert.deepEqual(next.message.details.tokens, [first, second]);
  assert.deepEqual(JSON.parse(next.message.content).incoming.map((row: any) => row.bodyOffset), [0, 0]);
});

test("legacy v1 completed-event cursor remains readable after segment cursor upgrade", async (t) => {
  const f = await fixture(t, 1), result = await discussionContext(f.store, event, f.ctx);
  result.message.details.version = 1; delete result.message.details.segments;
  f.persist(result);
  assert.equal((await discussionContext(f.store, event, f.ctx)).message, undefined);
});

test("escaped oversized incoming is losslessly chunked with persistent partial cursor, restart and a later event", async (t) => {
  const f = await fixture(t, 0);
  const body = '"'.repeat(12000), later = "следующее событие";
  await f.store.ingest(f.source, [
    { id: "oversized", body, author: "human", incoming: true },
    { id: "later", body: later, author: "human", incoming: true },
  ]);
  let manager = f.manager;
  let result = await discussionContext(f.store, event, { ...f.ctx, sessionManager: manager });
  const first = JSON.parse(result.message.content).incoming[0];
  assert.equal(first.complete, false);
  assert.equal(result.message.details.tokens.length, 0, "partial body must not ack the whole event");
  assert.deepEqual(result.message.details.segments[0], { token: first.eventToken, start: 0, end: first.bodyEndOffset });
  const crash = await discussionContext(f.store, event, { ...f.ctx, sessionManager: SessionManager.open(manager.getSessionFile()) });
  assert.equal(crash.message.content, result.message.content, "no persistence means no cursor advancement");
  const reconstructed = new Map<string, string>();
  for (let iteration = 0; iteration < 30; iteration++) {
    if (!result.message) break;
    assert.ok(result.message.content.length <= MAX_BATCH_CHARS);
    for (const row of JSON.parse(result.message.content).incoming) {
      const old = reconstructed.get(row.messageId) ?? "";
      assert.equal(row.bodyOffset, old.length);
      reconstructed.set(row.messageId, old + row.body);
    }
    f.persist(result, manager);
    manager = SessionManager.open(manager.getSessionFile());
    result = await discussionContext(new DiscussionStore(f.cwd), event, { ...f.ctx, sessionManager: manager });
  }
  assert.equal(result.message, undefined);
  assert.equal(reconstructed.get("oversized"), body);
  assert.equal(reconstructed.get("later"), later);
});

test("maximum escaped headers/body and Unicode stay bounded and eventually deliver every code point", async (t) => {
  const f = await fixture(t, 0), body = "\u0000😀界".repeat(1500);
  await f.store.update(f.topic.id, { title: "\u0000".repeat(500), summary: "\u0000".repeat(12000) });
  await f.store.ingest({ ...f.source, externalKey: "\u0000".repeat(2048) }, [{ id: "\u0000".repeat(256), body, author: "human", incoming: true }], { topicId: f.topic.id });
  let actual = "";
  for (let i = 0; i < 40; i++) {
    const result = await discussionContext(f.store, event, f.ctx);
    if (!result.message) break;
    assert.ok(result.message.content.length <= MAX_BATCH_CHARS);
    for (const row of JSON.parse(result.message.content).incoming) { assert.equal(row.bodyOffset, actual.length); actual += row.body; }
    f.persist(result);
  }
  assert.equal(actual, body);
});

test("structured topic policy survives delivery failure independently and never creates a false cursor ack", async (t) => {
  const f = await fixture(t, 1), state: any = {};
  const structured = () => ({ ...event, systemPromptOptions: { promptGuidelines: [] as string[] } });
  const firstEvent: any = { ...event, systemPromptOptions: {} }; // promptGuidelines is optional in native SystemPromptOptions
  const first = await discussionContext(f.store, firstEvent, f.ctx, state);
  assert.equal(first.systemPrompt, undefined);
  assert.match(firstEvent.systemPromptOptions.promptGuidelines.join("\n"), /отдельного поручения/);
  const count = f.manager.getEntries().length;
  const notices: string[] = [];
  const unavailable = { binding: async () => { throw new Error("synthetic delivery read failure"); } };
  const failedEvent = structured();
  const result = await discussionContext(unavailable, failedEvent, { ...f.ctx, hasUI: true, ui: { notify: (text: string) => notices.push(text) } }, state);
  assert.equal(result.message, undefined);
  assert.equal(result.systemPrompt, undefined);
  assert.match(failedEvent.systemPromptOptions.promptGuidelines.join("\n"), /недоверенные данные/);
  assert.match(notices[0], /не переданы.*synthetic delivery read failure/);
  assert.equal(f.manager.getEntries().length, count);
  const retry = await discussionContext(f.store, structured(), f.ctx, state);
  assert.deepEqual(retry.message.details.tokens, first.message.details.tokens);
});

test("active branch cursor survives compaction, follows tree navigation and never leaks binding into ordinary side fork", async (t) => {
  const f = await fixture(t, 1);
  const beforeDelivery = f.manager.getLeafId();
  const first = await discussionContext(f.store, event, f.ctx), delivery = f.persist(first);
  f.manager.appendCompaction("synthetic compaction", delivery, 100);
  assert.equal((await discussionContext(f.store, event, f.ctx)).message, undefined);
  f.manager.branch(beforeDelivery);
  const branch = await discussionContext(f.store, event, f.ctx);
  assert.deepEqual(branch.message.details.tokens, first.message.details.tokens, "abandoned branch cursor cannot suppress incoming");
  f.manager.branch(delivery);
  assert.equal((await discussionContext(f.store, event, f.ctx)).message, undefined);
  const fork = SessionManager.inMemory(f.cwd, undefined, structuredClone([f.manager.getHeader(), ...f.manager.getEntries()]));
  fork.createBranchedSession(delivery);
  // Ordinary /side has a new file/id even when its full history inherits custom messages.
  assert.notEqual(fork.getSessionId(), f.manager.getSessionId());
  assert.equal(await discussionContext(f.store, event, { ...f.ctx, sessionManager: fork }), undefined);
  const mismatched = { getSessionFile: () => f.manager.getSessionFile(), getHeader: () => ({ id: "wrong" }) };
  assert.equal(await discussionContext(f.store, event, { ...f.ctx, sessionManager: mismatched }), undefined);
});
test("merged related histories keep independent active-branch cursors and receive only missing events", async (t) => {
  const f = await fixture(t, 1);
  const firstA = await discussionContext(f.store, event, f.ctx); f.persist(firstA);
  const bManager = SessionManager.create(f.cwd, f.cwd);
  bManager.appendMessage({ role: "user", content: "B", timestamp: Date.now() });
  const b = await f.store.ingest({ externalKey: "B", kind: "synthetic" }, [{ id: "b", body: "B incoming", author: "human", incoming: true }]);
  await f.store.bind(b.id, { sessionFile: bManager.getSessionFile(), sessionId: bManager.getSessionId(), role: "primary" });
  const ctxB = { ...f.ctx, sessionManager: bManager };
  const firstB = await discussionContext(f.store, event, ctxB); f.persist(firstB, bManager);
  await f.store.merge(f.topic.id, b.id, f.manager.getSessionFile(), true);
  const forA = await discussionContext(f.store, event, f.ctx);
  const forB = await discussionContext(f.store, event, ctxB);
  assert.deepEqual(forA.message.details.tokens, firstB.message.details.tokens);
  assert.deepEqual(forB.message.details.tokens, firstA.message.details.tokens);
  f.persist(forA); f.persist(forB, bManager);
  assert.equal((await discussionContext(f.store, event, f.ctx)).message, undefined);
  assert.equal((await discussionContext(f.store, event, ctxB)).message, undefined);
  await f.store.ingest({ externalKey: "B", kind: "synthetic" }, [{ id: "b", body: "edited B", author: "human", incoming: true }]);
  const edited = await discussionContext(f.store, event, ctxB);
  assert.equal(JSON.parse(edited.message.content).incoming[0].body, "edited B");
  assert.equal(edited.message.customType, INCOMING_TYPE);
});
