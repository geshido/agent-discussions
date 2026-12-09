const { execFileSync, spawnSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { delimiter, isAbsolute, join } = require("node:path");

function supportsRuntime(version) {
  const [major, minor] = version.trim().replace(/^v/, "").split(".").map(Number);
  return major > 22 || (major === 22 && minor >= 19);
}

function useSupportedNode() {
  if (supportsRuntime(process.version)) return false;
  const paths = (process.env.PATH || "").split(delimiter).filter(isAbsolute);
  for (const directory of new Set(paths)) {
    const node = join(directory, "node");
    let version;
    try { version = execFileSync(node, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); }
    catch { continue; }
    if (!supportsRuntime(version)) continue;
    const result = spawnSync(node, [__filename, ...process.argv.slice(2)], { stdio: "inherit" });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
    return true;
  }
  throw new Error("Discussions requires Node.js 22.19 or newer on PATH");
}

async function main() {
  if (useSupportedNode()) return;
  const { discussionCommand } = await import("./discussion-cli.mts");
  const args = JSON.parse(process.argv[3] ?? readFileSync(0, "utf8"));
  const result = await discussionCommand(process.cwd(), process.argv[2], args);
  process.stdout.write(JSON.stringify(result) + "\n");
}

main().catch((error) => {
  process.stderr.write(error.message + "\n");
  process.exitCode = 1;
});
