import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jiti } from "./test-support.ts";

const { DiscussionStore } = await jiti.import("./store.ts");
const { readWatch, updateWatch } = await jiti.import("./watch-state.ts");
const { discussionCommand } = await jiti.import("./discussion-cli.ts");

const pr = "stash:PROJECT/repo/pr/77";
const channel = "mattermost:channel:channel-id";
const prSource = { kind: "stash-pr", externalKey: `${pr}/thread/1` };
const channelSource = { kind: "mattermost", externalKey: "mattermost:post:root-id" };
const message = (id: number) => ({ id: String(id), body: "A question", author: "human", incoming: true });

async function fixture(t: any) {
  const cwd = await mkdtemp(join(tmpdir(), "discussions-test-"));
  const owner = { harness: "pi", sessionId: "pi-main", sessionFile: join(cwd, "main.jsonl") };
  t.after(() => rm(cwd, { force: true, recursive: true }));
  return {
    cwd, owner, store: new DiscussionStore(cwd),
    cli: (action: string, objectKey: string, args: object = {}) => discussionCommand(cwd, action, { objectKey, ...args }),
    path: (slug: string, ...tail: string[]) => join(cwd, "discussions", slug, ...tail),
  };
}

test("Pi and Codex share topic IDs, messages, chat bindings and status moves", async (t) => {
  const { cwd, owner, store, cli, path } = await fixture(t);
  await updateWatch(cwd, pr, owner, "start", { slug: "repo-77" });
  const a = await store.ingest(prSource, [message(1)], { objectKey: pr });
  const id = a.id, file = `${id}.json`;
  assert.equal((await cli("list", pr))[0].id, id);
  await cli("bind", pr, { id, threadId: "side-1" });
  await cli("status", pr, { id, status: "done" });
  assert.deepEqual(await readdir(path("repo-77", "open")), []);
  assert.deepEqual(await readdir(path("repo-77", "done")), [file]);
  const reopened = await store.ingest(prSource, [message(2)], { objectKey: pr });
  assert.deepEqual(reopened.codexThreadIds, ["side-1"]);
  assert.equal(reopened.id, id);
  assert.deepEqual(await readdir(path("repo-77", "done")), []);
  await cli("status", pr, { id, status: "deferred", archived: true });
  assert.deepEqual(await readdir(path("repo-77", "archived")), [file]);
  assert.equal((await cli("status", pr, { id, archived: false })).status, "deferred");
  assert.deepEqual(await readdir(path("repo-77", "deferred")), [file]);
  const b = await cli("ingest", pr, { source: { ...prSource, externalKey: `${pr}/thread/2` }, messages: [message(3)] });
  await store.merge(id, b.id, undefined, true);
  assert.equal((await cli("read", pr, { id: b.id })).id, id);
  assert.equal((await cli("list", pr)).length, 1);
});

test("rerunning a watcher reuses the chosen slug; Codex-to-Pi handoff preserves baseline", async (t) => {
  const { cwd, owner, cli, path } = await fixture(t);
  await cli("start", channel, { slug: "duty-support", sessionId: "codex-main", checkpoint: { watchId: "codex-job" } });
  const baseline = { lastPost: "post-id" };
  await cli("save", channel, { sessionId: "codex-main", checkpoint: { baseline } });
  await assert.rejects(updateWatch(cwd, channel, owner, "start"), /Stop the recorded watcher/);
  await cli("stop", channel, { sessionId: "codex-main" });
  await updateWatch(cwd, channel, owner, "start", { slug: "another-name" });
  assert.deepEqual((await cli("session", channel)).state.owner, owner);
  assert.deepEqual((await readWatch(cwd, channel)).checkpoint, { baseline });
  assert.equal(JSON.parse(await readFile(path("duty-support", "session.json"), "utf8")).cwd, await realpath(cwd));
  assert.deepEqual(await readdir(join(cwd, "discussions")), ["duty-support"]);
  await assert.rejects(updateWatch(cwd, pr, owner, "start", { slug: "duty-support" }), /slug is already in use/);
});

test("reimport migrates one legacy topic while leaving ordinary Pi topics available", async (t) => {
  const { cwd, owner, store, path } = await fixture(t);
  const manual = await store.create("Local only");
  const legacy = await store.ingest(prSource, [message(1)]);
  await updateWatch(cwd, pr, owner, "start", { slug: "review" });
  assert.equal((await store.ingest(prSource, [message(1)], { objectKey: pr })).id, legacy.id);
  assert.deepEqual(await readdir(path("review", "open")), [`${legacy.id}.json`]);
  assert.equal((await store.read(manual.id)).title, "Local only");
  assert.ok(!(await readdir(store.root)).includes(`${legacy.id}.json`));
  assert.equal((await store.ingest(prSource, [message(1)])).id, legacy.id);
});

test("source ID deduplication and merge stay within the observation object", async (t) => {
  const { cwd, owner, store, cli } = await fixture(t);
  await updateWatch(cwd, channel, owner, "start", { slug: "support" });
  const shift = `${channel}:shift:today`;
  await updateWatch(cwd, shift, owner, "start", { slug: "support-today" });
  const a = await cli("ingest", channel, { source: channelSource, messages: [message(1)] });
  const b = await cli("ingest", shift, { source: channelSource, messages: [message(1)] });
  assert.notEqual(a.id, b.id);
  assert.equal((await cli("list", shift)).length, 1);
  await assert.rejects(cli("read", shift, { id: a.id }), /another observation object/);
  await assert.rejects(store.ingest(channelSource, [message(2)]), /objectKey/);
  await assert.rejects(store.merge(a.id, b.id, undefined, true), /different observation objects/);
  assert.equal((await store.all()).length, 2);
});
