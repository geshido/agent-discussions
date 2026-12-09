const { execFileSync } = require("node:child_process");
const { existsSync, mkdirSync, realpathSync } = require("node:fs");
const { join } = require("node:path");

const output = process.argv[2];
if (!output) {
  console.error("Usage: node examples/demo/seed.cjs <demo directory>");
  process.exit(1);
}
mkdirSync(output, { recursive: true });
const cwd = realpathSync(output);
if (existsSync(join(cwd, "discussions"))) {
  console.error("Choose a directory without existing discussions.");
  process.exit(1);
}

const script = join(__dirname, "../../skills/discussions/scripts/discussion-state.cjs");
const call = (action, data) => JSON.parse(execFileSync(process.execPath, [script, action], {
  cwd, encoding: "utf8", input: JSON.stringify(data),
}));
const projects = [
  ["parcel-api", 42, [
    ["Retry requests with the same key", "Could we keep the idempotency key across retries?", "open"],
    ["Document the batch limit", "The guide now includes the maximum batch size.", "archived"],
    ["Show an example error response", "The response example now covers invalid addresses.", "archived"],
  ]],
  ["inventory-ui", 18, [
    ["Keep filters when returning to the list", "Can we restore the selected warehouse after opening an item?", "open"],
    ["Align the empty-state copy", "The empty state now uses the same label as the filter.", "archived"],
  ]],
];
for (const [repo, number, discussions] of projects) {
  const objectKey = `demo:${repo}/pr/${number}`;
  const slug = `${repo}-${number}`;
  const sessionId = `demo-${slug}`;
  call("start", { objectKey, slug, sessionId });
  for (const [index, [title, body, status]] of discussions.entries()) {
    const thread = index + 1;
    const url = `https://example.com/${repo}/pull/${number}#thread-${thread}`;
    const topic = call("ingest", {
      objectKey, title,
      source: { externalKey: `${objectKey}/thread/${thread}`, kind: "pr", url },
      messages: [{ id: "1", body, author: "human", incoming: status === "open" }],
    });
    if (repo === "parcel-api" && thread === 1) {
      call("ingest", {
        objectKey, topicId: topic.id,
        source: { externalKey: "demo:parcel-api/design/retries", kind: "link",
          url: "https://example.com/parcel-api/design/retries" },
        messages: [{ id: "1", body: "The retry design already describes the key's lifetime.", author: "self", incoming: false }],
      });
    }
    if (status === "archived") call("status", { objectKey, id: topic.id, archived: true });
  }
  call("stop", { objectKey, sessionId });
}

console.log(cwd);
