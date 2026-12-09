const { homedir } = require("node:os");
const { dirname, join } = require("node:path");
const { readFileSync } = require("node:fs");

async function main() {
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  const release = readFileSync(join(agentDir, "install", "current-version"), "utf8").trim();
  if (!/^[\w][\w.+-]*$/.test(release)) throw new Error("Invalid installed Pi release");
  const modules = join(agentDir, "install", "releases", release, "node_modules");
  const resolveModule = (name) => require.resolve(name, { paths: [modules] });
  const { createJiti } = require(resolveModule("jiti"));
  const importer = createJiti(__filename, { alias: {
    "@earendil-works/pi-coding-agent": join(dirname(resolveModule("@earendil-works/pi-tui")), "../../pi-coding-agent/dist/index.js"),
    "@earendil-works/pi-tui": resolveModule("@earendil-works/pi-tui"),
    "typebox": resolveModule("typebox"),
  } });
  const { openPiTopic } = await importer.import(join(__dirname, "desktop-open.ts"));
  const [objectKey, id] = process.argv.slice(2);
  const target = await openPiTopic(process.cwd(), objectKey, id);
  process.stdout.write(JSON.stringify(target) + "\n");
}

main().catch((error) => {
  process.stderr.write(error.message + "\n");
  process.exitCode = 1;
});
