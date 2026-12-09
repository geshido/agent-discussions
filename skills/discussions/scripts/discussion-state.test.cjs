const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdtempSync, mkdirSync, existsSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");
const test = require("node:test");

test("the skill CLI imports and manages discussions without Pi or npm packages", (t) => {
  const temp = mkdtempSync(join(tmpdir(), "discussions-cli-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const home = join(temp, "home");
  const cwd = join(temp, "work");
  mkdirSync(home);
  mkdirSync(cwd);

  const env = {
    HOME: home, USERPROFILE: home, PATH: dirname(process.execPath),
    PI_CODING_AGENT_DIR: join(home, "missing-pi"),
  };
  const objectKey = "demo:pr:1";
  const run = (action, args = {}) => JSON.parse(execFileSync(process.execPath, [
    join(__dirname, "discussion-state.cjs"), action,
  ], { cwd, env, encoding: "utf8", input: JSON.stringify(args) }));
  const call = (action, args) => run(action, { objectKey, ...args });

  assert.deepEqual(run("catalog"), []);
  assert.equal(existsSync(join(cwd, "discussions")), false);
  const started = call("start", { sessionId: "base", slug: "demo" });
  assert.equal(started.state.owner.harness, "codex");
  const payload = {
    source: { externalKey: "thread-1", kind: "pr", url: "https://example.com/pr/1#thread-1" },
    messages: [{ id: "m1", body: "Проверь статус", author: "human", incoming: true }],
  };
  const topic = call("ingest", payload);
  assert.equal(call("ingest", payload).id, topic.id);
  assert.equal(run("catalog")[0].topics[0].unread, true);
  assert.equal(call("read", { id: topic.id }).sources[0].url, payload.source.url);
  assert.equal(call("mark-read", { id: topic.id }).unread, false);
  call("status", { id: topic.id, status: "deferred" });
  assert.equal(existsSync(join(cwd, "discussions", "demo", "deferred", topic.id + ".json")), true);
  call("bind", { id: topic.id, threadId: "fork" });
  assert.deepEqual(call("read", { id: topic.id }).codexThreadIds, ["fork"]);
  assert.equal(call("stop", { sessionId: "base" }).state.active, false);
});
