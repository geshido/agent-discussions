import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jiti } from "./test-support.ts";

const { discussionCommand } = await jiti.import("./discussion-cli.ts");
const { DiscussionSessions } = await jiti.import("./sessions.ts");
const { DiscussionStore } = await jiti.import("./store.ts");
const { updateWatch } = await jiti.import("./watch-state.ts");

test("Herdr prepares a topic fork from the saved Pi base and reuses the same session", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "herdr-topic-open-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const cwd = await realpath(temp);
  const objectKey = "mattermost:channel:demo";
  const base = join(cwd, "main.jsonl");
  const sessionId = "pi-base";
  const time = new Date().toISOString();
  const original = [
    { type: "session", version: 3, id: sessionId, timestamp: time, cwd },
    { type: "message", id: "11111111", parentId: null, timestamp: time,
      message: { role: "user", content: [{ type: "text", text: "Synthetic checkpoint" }], timestamp: Date.now() } },
  ].map((line) => JSON.stringify(line)).join("\n") + "\n";
  await writeFile(base, original, { mode: 0o600 });
  await updateWatch(cwd, objectKey, { harness: "pi", sessionId, sessionFile: base }, "start", { slug: "demo" });
  const call = (action: string, args: object = {}) => discussionCommand(cwd, action, { objectKey, ...args });
  const topic = await call("ingest", {
    title: "Test launch", source: { kind: "mattermost", externalKey: "post-id" },
    messages: [{ id: "1", body: "Synthetic incoming", author: "human", incoming: true }],
  });
  assert.equal((await call("catalog"))[0].topics[0].id, topic.id);
  const first = await call("desktop-open", { id: topic.id });
  assert.equal(first.program, "pi");
  assert.notEqual(first.session, base);
  assert.equal(JSON.parse((await readFile(first.session, "utf8")).split("\n")[0]).parentSession, base);
  assert.equal(await readFile(base, "utf8"), original);
  assert.deepEqual(await call("desktop-open", { id: topic.id }), first);
  const stored = await call("read", { id: topic.id });
  const store = new DiscussionStore(cwd);
  const sessions = new DiscussionSessions({}, store, {
    env: { HC_TERMINAL_ID: "t42", HC_TERMINAL_SOCKET: "/tmp/fake.sock" },
    pid: process.pid, alive: () => true,
  });
  const context = { sessionManager: {
    getSessionFile: () => first.session, getHeader: () => ({ id: stored.sessions[0].sessionId }),
  } };
  await sessions.register(context);
  const live = await call("desktop-open", { id: topic.id });
  assert.equal(live.terminal, "t42");
  await sessions.release(context);
  assert.equal((await call("desktop-open", { id: topic.id })).terminal, undefined);
});
