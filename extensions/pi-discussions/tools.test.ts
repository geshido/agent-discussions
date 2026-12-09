import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { mkdtemp, rm, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { jiti, agentDist } from "./test-support.ts";
const { loadExtensions } = await jiti.import(join(agentDist, "core/extensions/loader.js"));
const { Value } = await jiti.import("typebox/value");
const { SessionManager } = await jiti.import(join(agentDist, "core/session-manager.js"));
const { DiscussionStore } = await jiti.import("./store.ts");
const { validateToolArguments } = await jiti.import(join(agentDist, "../../pi-ai/dist/utils/validation.js"));
async function fixture(t: any) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-discussions-tools-"));
  const result = await loadExtensions([fileURLToPath(new URL("./index.ts", import.meta.url))], cwd);
  assert.deepEqual(result.errors, []);
  const extension = result.extensions[0];
  const notes: string[] = [];
  const ctx = { mode: "json", hasUI: false, cwd, isIdle: () => true, sessionManager: { getLeafId: () => null, getSessionFile: () => undefined, getHeader: () => undefined }, ui: { notify: (message: string) => notes.push(message) } };
  const event = async (name: string) => { for (const handler of extension.handlers.get(name) ?? []) await handler({}, ctx); };
  t.after(async () => { await event("session_shutdown"); await rm(cwd, { recursive: true, force: true }); });
  await event("session_start");
  const call = async (name: string, args: any) => {
    const tool = extension.tools.get(name).definition;
    const validated = validateToolArguments(tool, { type: "toolCall", id: "synthetic-call", name, arguments: args });
    assert.ok(Value.Check(tool.parameters, validated), `host-validated schema accepts ${name}`);
    const result = await tool.execute("synthetic-call", validated, undefined, undefined, ctx);
    assert.ok(Buffer.byteLength(result.content[0].text) <= 24 * 1024);
    assert.deepEqual(JSON.parse(result.content[0].text), result.details);
    return result.details;
  };
  return { call, ctx, cwd, extension, event, notes };
}
test("actual loader schemas and every tool execute on temp store without opening a session or turn", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await readdir(f.cwd), []);
  const a = await f.call("discussions_create", { title: "A", summary: "локальная" });
  const b = await f.call("discussions_create", { title: "B" });
  const source = { externalKey: "synthetic:thread", kind: "synthetic" };
  await f.call("discussions_link", { id: a.id, source });
  await f.call("discussions_ingest", { source, messages: [{ id: "m", body: "inbound", author: "human", incoming: true }] });
  await f.call("discussions_update", { id: a.id, status: "done", title: "renamed" });
  await f.call("discussions_mark_read", { id: a.id });
  const listed = await f.call("discussions_list", { status: "done", unread: false, externalKey: source.externalKey, limit: 1 });
  assert.equal(listed.items[0].id, a.id);
  const read = await f.call("discussions_read", { id: a.id });
  assert.equal(read.page.items[0].body, "inbound");
  assert.equal(read.status, "done"); assert.equal(read.unread, false);
  await f.call("discussions_suggest_merge", { id: a.id, candidateId: b.id, reason: "явное предложение" });
  assert.equal((await f.call("discussions_list", {})).total, 2);
  await f.call("discussions_merge", { targetId: a.id, sourceId: b.id, confirmed: true, userInstruction: "Пользователь явно поручил объединить A и B" });
  assert.equal((await f.call("discussions_read", { id: b.id })).id, a.id);
  assert.equal((await f.call("discussions_list", {})).total, 1);
  assert.equal((await f.call("discussions_read", { id: a.id, section: "sessions" })).page.total, 0);
});
test("real tool schemas reject traversal/unknown keys/unconfirmed merge; pagination and body chunks are lossless", async (t) => {
  const f = await fixture(t);
  const readSchema = f.extension.tools.get("discussions_read").definition.parameters;
  assert.equal(Value.Check(readSchema, { id: "../../escape" }), false);
  assert.equal(Value.Check(readSchema, { id: "d_test", injected: true }), false);
  const mergeSchema = f.extension.tools.get("discussions_merge").definition.parameters;
  assert.equal(Value.Check(mergeSchema, { targetId: "d_a", sourceId: "d_b", confirmed: false, userInstruction: "" }), false);
  for (let i = 0; i < 22; i++) await f.call("discussions_create", { title: `topic ${i}` });
  const first = await f.call("discussions_list", { limit: 20 });
  assert.equal(first.items.length, 20); assert.equal(first.nextOffset, 20);
  const second = await f.call("discussions_list", { limit: 20, offset: first.nextOffset });
  assert.equal(second.items.length, 2); assert.equal(second.nextOffset, null);
  const source = { externalKey: "body-chunks", kind: "synthetic" }, body = "длинное сообщение ".repeat(300);
  const topic = await f.call("discussions_ingest", { source, messages: [{ id: "message", body, author: "human", incoming: true }] });
  let reconstructed = "", offset = 0;
  do {
    const read = await f.call("discussions_read", { id: topic.id, externalKey: source.externalKey, messageId: "message", bodyOffset: offset, bodyChars: 1000, limit: 1 });
    reconstructed += read.page.items[0].body; offset = read.page.items[0].nextBodyOffset;
  } while (offset !== null);
  assert.equal(reconstructed, body);
});
test("CJK and escaped summary are losslessly readable under the serialized byte cap at limit 1", async (t) => {
  const f = await fixture(t);
  for (const summary of ["界".repeat(12000), "\u0000\"".repeat(6000)]) {
    const topic = await f.call("discussions_create", { title: "Long summary", summary });
    assert.equal(topic.summaryLength, summary.length);
    let offset: number | null = 0, reconstructed = "";
    while (offset !== null) {
      const read = await f.call("discussions_read", { id: topic.id, limit: 1, summaryOffset: offset, summaryChars: 2000 });
      assert.equal(read.summaryOffset, reconstructed.length);
      reconstructed += read.summary; offset = read.nextSummaryOffset;
    }
    assert.equal(reconstructed, summary);
  }
});

test("byte-aware source pages and text cursors make maximum escaped keys/URLs accessible without raw files", async (t) => {
  const f = await fixture(t);
  const topic = await f.call("discussions_create", { title: "Escaped sources", summary: "界".repeat(12000) });
  const keys: string[] = [];
  const url = "\u0000".repeat(4096);
  for (let i = 0; i < 20; i++) {
    const externalKey = "\u0000".repeat(2040) + i; keys.push(externalKey);
    await f.call("discussions_link", { id: topic.id, source: { externalKey, kind: "\u0000".repeat(128), url, lifecycle: "\u0000".repeat(256) } });
  }
  const rows: any[] = []; let offset: number | null = 0;
  while (offset !== null) {
    const read = await f.call("discussions_read", { id: topic.id, section: "sources", limit: 20, offset });
    assert.ok(read.page.items.length > 0 && read.page.items.length < 20);
    rows.push(...read.page.items); offset = read.page.nextOffset;
  }
  assert.equal(rows.length, 20);
  for (const field of ["externalKey", "url"]) {
    const cursor = rows[0].textCursors.find((c: any) => c.path.at(-1) === field);
    assert.ok(cursor);
    let actual = rows[0][field], next: number | null = cursor.nextOffset;
    while (next !== null) {
      const read = await f.call("discussions_read", { id: topic.id, section: "text", textPath: cursor.path, textOffset: next, textChars: 2000 });
      assert.equal(read.text.offset, actual.length);
      actual += read.text.value; next = read.text.nextOffset;
    }
    assert.equal(actual, field === "externalKey" ? keys[0] : url);
  }
  const raw = { limit: "1", offset: "0" };
  assert.equal((await f.call("discussions_list", raw)).items.length, 1);
  assert.equal(raw.limit, "1", "host coercion does not mutate original tool call");
  await assert.rejects(f.call("discussions_read", { id: topic.id, section: "text", textPath: ["__proto__", "constructor"] }), /не найдено/);
});

test("loaded default runtime injects bounded persistent incoming and guidelines into an exact bound native session", async (t) => {
  const f = await fixture(t);
  const manager = SessionManager.create(f.cwd, f.cwd);
  manager.appendMessage({ role: "user", content: "native seed", timestamp: Date.now() });
  f.ctx.sessionManager = manager;
  const topic = await f.call("discussions_ingest", { source: { externalKey: "native-context", kind: "synthetic" }, messages: [{ id: "m", body: "проверить данные", author: "human", incoming: true }] });
  await new DiscussionStore(f.cwd).bind(topic.id, { sessionFile: manager.getSessionFile(), sessionId: manager.getSessionId(), role: "primary" });
  const hook = f.extension.handlers.get("before_agent_start")[0];
  const first = await hook({ messageType: "user", systemPrompt: "native system" }, f.ctx);
  assert.match(first.systemPrompt, /отдельного поручения/);
  assert.equal(JSON.parse(first.message.content).incoming[0].body, "проверить данные");
  manager.appendCustomMessageEntry(first.message.customType, first.message.content, first.message.display, first.message.details);
  const after = await hook({ messageType: "custom", systemPrompt: "native system" }, f.ctx);
  assert.equal(after.message, undefined);
  assert.match(after.systemPrompt, /недоверенные данные/);
});

test("default startup caches exact binding policy so a later delivery read failure still returns structured guidelines", async (t) => {
  const f = await fixture(t), manager = SessionManager.create(f.cwd, f.cwd);
  manager.appendMessage({ role: "user", content: "seed", timestamp: Date.now() });
  f.ctx.sessionManager = manager; f.ctx.hasUI = true;
  const topic = await f.call("discussions_create", { title: "policy" });
  const peer = new DiscussionStore(f.cwd);
  await peer.bind(topic.id, { sessionFile: manager.getSessionFile(), sessionId: manager.getSessionId(), role: "primary" });
  await f.event("session_shutdown"); await f.event("session_start");
  await writeFile(join(peer.root, `${topic.id}.json`), "{broken");
  const input = { messageType: "user", systemPrompt: "native system", systemPromptOptions: { promptGuidelines: [] as string[] } };
  const hook = f.extension.handlers.get("before_agent_start")[0];
  const result = await hook(input, f.ctx);
  assert.equal(result.message, undefined); assert.equal(result.systemPrompt, undefined);
  assert.match(input.systemPromptOptions.promptGuidelines.join("\n"), /отдельного поручения/);
  assert.ok(f.notes.some((note) => note.includes("не переданы")));
});

test("archive tools preserve status, session and PR identity through incoming updates", async (t) => {
  const f = await fixture(t);
  const source = { externalKey: "synthetic:archived-thread", kind: "synthetic" };
  const message = { id: "m1", body: "first", author: "human", incoming: true };
  const original = await f.call("discussions_ingest", { source, messages: [message] });
  const binding = { sessionFile: join(f.cwd, "saved.jsonl"), sessionId: "saved", role: "primary" };
  await new DiscussionStore(f.cwd).bind(original.id, binding);
  const archived = await f.call("discussions_update", { id: original.id, archived: true });
  assert.equal(archived.archived, true);
  assert.equal(archived.status, original.status);
  assert.equal(archived.unread, original.unread);
  assert.equal((await f.call("discussions_list", { archived: false })).total, 0);
  await f.event("session_shutdown");
  await f.event("session_start");
  const incoming = await f.call("discussions_ingest", { source, messages: [{ ...message, id: "m2", body: "next" }] });
  assert.equal(incoming.id, original.id);
  assert.equal(incoming.archived, true);
  assert.equal((await f.call("discussions_list", { externalKey: source.externalKey })).total, 1);
  assert.equal((await f.call("discussions_list", { archived: true })).items[0].id, original.id);
  const sessions = await f.call("discussions_read", { id: original.id, section: "sessions" });
  assert.equal(sessions.page.items[0].sessionFile, binding.sessionFile);
  const restored = await f.call("discussions_update", { id: original.id, archived: false });
  assert.equal(restored.archived, false);
  assert.equal((await f.call("discussions_list", { archived: false })).items[0].id, original.id);
  assert.equal((await f.call("discussions_read", { id: original.id })).page.total, 2);
});

test("status without ID applies only to the discussion bound to the current session", async (t) => {
  const f = await fixture(t);
  const discussions = f.extension.commands.get("discussions");
  const topic = await f.call("discussions_create", { title: "Current discussion" });
  const other = await f.call("discussions_create", { title: "Another discussion" });
  f.ctx.hasUI = true;
  await discussions.handler("status done", f.ctx);
  assert.match(f.notes.at(-1)!, /не привязана к теме/);
  const manager = SessionManager.create(f.cwd, f.cwd);
  manager.appendMessage({ role: "user", content: "Synthetic discussion", timestamp: Date.now() });
  await new DiscussionStore(f.cwd).bind(topic.id, {
    sessionFile: manager.getSessionFile(), sessionId: manager.getSessionId(), role: "primary",
  });
  const wrongSession = { getSessionFile: () => manager.getSessionFile(), getHeader: () => ({ id: "another-session" }) };
  await discussions.handler("status done", { ...f.ctx, sessionManager: wrongSession });
  assert.match(f.notes.at(-1)!, /не привязана к теме/, "matching file alone is insufficient");
  const bound = { ...f.ctx, sessionManager: manager };
  for (const status of ["deferred", "open", "done"]) {
    await discussions.handler(`status ${status}`, bound);
    assert.equal((await f.call("discussions_read", { id: topic.id })).status, status);
  }
  await discussions.handler("status archived", bound);
  const archived = await f.call("discussions_read", { id: topic.id });
  assert.equal(archived.archived, true);
  assert.equal(archived.status, "done");
  assert.equal((await f.call("discussions_read", { id: other.id })).status, "open");
  await discussions.handler(`status ${other.id} archived`, f.ctx);
  assert.equal((await f.call("discussions_read", { id: other.id })).archived, true);
});

test("manual local commands create/status/read/archive/restore without LLM", async (t) => {
  const f = await fixture(t);
  const discussions = f.extension.commands.get("discussions");
  await discussions.handler("new Локальная тема", f.ctx);
  const topic = (await f.call("discussions_list", {})).items[0];
  await discussions.handler(`status ${topic.id} deferred`, f.ctx);
  await discussions.handler(`read ${topic.id}`, f.ctx);
  const updated = await f.call("discussions_read", { id: topic.id });
  assert.equal(updated.status, "deferred"); assert.equal(updated.unread, false);
  await discussions.handler(`archive ${topic.id}`, f.ctx);
  assert.equal((await f.call("discussions_read", { id: topic.id })).archived, true);
  await f.event("session_shutdown");
  await f.event("session_start");
  assert.equal((await f.call("discussions_list", { archived: true })).total, 1);
  await discussions.handler(`restore ${topic.id}`, f.ctx);
  const restored = await f.call("discussions_read", { id: topic.id });
  assert.equal(restored.archived, false);
  assert.equal(restored.status, "deferred");
});

test("Pi watch tools register the main session and import scoped topics into the agent cwd", async (t) => {
  const f = await fixture(t);
  const objectKey = "mattermost:channel:demo";
  const request = { objectKey, action: "start", slug: "duty" };
  assert.equal(await f.call("discussions_watch_read", { objectKey }), null);
  await assert.rejects(f.call("discussions_watch", request), /Pi/);
  f.ctx.sessionManager.getSessionFile = () => join(f.cwd, "main.jsonl");
  f.ctx.sessionManager.getHeader = () => ({ id: "pi-main" });
  const start = await f.call("discussions_watch", request);
  assert.equal(start.owner.sessionId, "pi-main");
  assert.ok(start.file.endsWith("/discussions/duty/session.json"));
  const topic = await f.call("discussions_ingest", {
    objectKey, source: { externalKey: "mattermost:post:root", kind: "mattermost" },
    messages: [{ id: "root", body: "Incoming", author: "human", incoming: true }],
  });
  assert.equal((await f.call("discussions_list", { objectKey })).items[0].id, topic.id);
  assert.deepEqual(await readdir(join(f.cwd, "discussions", "duty", "open")), [`${topic.id}.json`]);
  const stop = await f.call("discussions_watch", { objectKey, action: "stop", checkpoint: { baseline: { lastPost: "root" } } });
  assert.equal(stop.active, false);
});
