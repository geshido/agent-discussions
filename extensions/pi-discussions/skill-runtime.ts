import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const scripts = join(process.env.DISCUSSIONS_SKILL_DIR || join(homedir(), ".agents", "skills", "discussions"), "scripts");

function load(name: string) {
  const path = join(scripts, name);
  try {
    return require(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "MODULE_NOT_FOUND") {
      throw new Error(`The discussions skill is required. Install it at ${join(scripts, "..")} or set DISCUSSIONS_SKILL_DIR.`, { cause: error });
    }
    throw error;
  }
}

export const { DiscussionStore, MAX_FILE_BYTES }: typeof import("../../../../.agents/skills/discussions/scripts/store.mts") = load("store.mts");
export const { readWatch, sessionPath, updateWatch, watchedObjects }: typeof import("../../../../.agents/skills/discussions/scripts/watch-state.mts") = load("watch-state.mts");
export const { Id, Status, MessageInput, SourceInput }: typeof import("../../../../.agents/skills/discussions/scripts/model.mts") = load("model.mts");
export const { displayText, STORE_ERROR_ID }: typeof import("../../../../.agents/skills/discussions/scripts/presentation.mts") = load("presentation.mts");

export const { discussionCommand }: typeof import("../../../../.agents/skills/discussions/scripts/discussion-cli.mts") = load("discussion-cli.mts");

export type DiscussionStore = import("../../../../.agents/skills/discussions/scripts/store.mts").DiscussionStore;
export type { TopicData, BindingData } from "../../../../.agents/skills/discussions/scripts/model.mts";
export type { WatchState } from "../../../../.agents/skills/discussions/scripts/watch-state.mts";
export type { DiscussionSource, DiscussionSummary, DiscussionMessagePreview } from "../../../../.agents/skills/discussions/scripts/presentation.mts";
