import { constants } from "node:fs";
import { mkdir, lstat, mkdtemp, open, readdir, realpath, rename, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { serialize } from "./queue.mts";
import type { TopicData } from "./model.mts";

export const BUCKETS = ["open", "deferred", "done", "archived"] as const;
const slugPattern = /^[a-z0-9][a-z0-9._-]{0,99}$/;
export type Owner = { harness: "pi" | "codex"; sessionId: string; sessionFile?: string };
type Checkpoint = { watchId?: string; stopAt?: string; baseline?: object; processedEventIds?: string[] };
export type WatchState = {
  version: 1;
  objectKey: string;
  slug: string;
  cwd: string;
  owner: Owner;
  active: boolean;
  checkpoint: Checkpoint;
};

export const objectRoot = (cwd: string) => join(cwd, "discussions");
export const topicBucket = (topic: TopicData) => topic.archived ? "archived" : topic.status;
export const sessionPath = (cwd: string, slug: string) => join(objectRoot(cwd), slug, "session.json");
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

export function assertObjectKey(objectKey: string): void {
  if (typeof objectKey !== "string" || !objectKey.trim() || objectKey !== objectKey.trim()
    || objectKey.length > 2048 || /[\x00-\x1f\x7f]/.test(objectKey)) throw new Error("Invalid observation object key");
}

export async function objectDirectory(path: string, create = false): Promise<boolean> {
  if (create) {
    try { await mkdir(path, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  const stat = await lstat(path).catch((error) => { if (!missing(error)) throw error; });
  if (!stat && !create) return false;
  if (!stat?.isDirectory() || stat.isSymbolicLink()) throw new Error(`Invalid or symlinked discussions directory: ${path}`);
  return true;
}

async function readSession(path: string): Promise<string | undefined> {
  const stat = await lstat(path).catch((error) => { if (!missing(error)) throw error; });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error(`Invalid discussions state file: ${path}`);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const current = await file.stat();
    if (stat.ino !== current.ino || stat.dev !== current.dev || current.nlink !== 1) throw new Error(`Discussions state changed: ${path}`);
    return await file.readFile("utf8");
  } finally { await file.close(); }
}

function validOwner(owner: Owner) {
  return typeof owner?.sessionId === "string" && owner.sessionId.length > 0
    && (owner.harness === "codex" ? owner.sessionFile === undefined
      : owner.harness === "pi" && typeof owner.sessionFile === "string" && owner.sessionFile.length > 0);
}

function checkpointFields(input: Checkpoint = {}): Checkpoint {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid watch checkpoint");
  const { watchId, stopAt, baseline, processedEventIds } = input;
  if ([watchId, stopAt].some((value) => value !== undefined && typeof value !== "string")
    || (baseline !== undefined && (!baseline || typeof baseline !== "object"))
    || (processedEventIds !== undefined && (!Array.isArray(processedEventIds)
      || processedEventIds.some((id) => typeof id !== "string" || !id)))) throw new Error("Invalid watch checkpoint");
  return Object.fromEntries(Object.entries({ watchId, stopAt, baseline, processedEventIds })
    .filter(([, value]) => value !== undefined));
}

export async function watchedObjects(cwd: string): Promise<Map<string, WatchState>> {
  const objects = new Map<string, WatchState>();
  const root = objectRoot(cwd);
  if (!await objectDirectory(root)) return objects;
  for (const slug of (await readdir(root)).sort()) {
    if (!slugPattern.test(slug)) continue;
    const entry = join(root, slug);
    const stat = await lstat(entry).catch((error) => { if (!missing(error)) throw error; });
    if (!stat?.isDirectory() || stat.isSymbolicLink()) continue;
    const raw = await readSession(sessionPath(cwd, slug));
    if (raw === undefined) continue;
    const state = JSON.parse(raw) as WatchState;
    assertObjectKey(state?.objectKey);
    if (state.version !== 1 || state.slug !== slug || typeof state.cwd !== "string"
      || typeof state.active !== "boolean" || !validOwner(state.owner) || !state.checkpoint) {
      throw new Error(`Invalid discussions state: ${slug}/session.json`);
    }
    checkpointFields(state.checkpoint);
    if (objects.has(state.objectKey)) throw new Error("Multiple discussions directories for the same object");
    objects.set(state.objectKey, state);
  }
  return objects;
}

export async function readWatch(cwd: string, objectKey: string): Promise<WatchState | undefined> {
  assertObjectKey(objectKey);
  return (await watchedObjects(cwd)).get(objectKey);
}

export async function updateWatch(cwd: string, objectKey: string, owner: Owner,
  action: "start" | "save" | "stop", input: { slug?: string; checkpoint?: Checkpoint } = {}): Promise<WatchState> {
  assertObjectKey(objectKey);
  if (!validOwner(owner)) throw new Error("A saved main session is required");
  if (action !== "start" && action !== "save" && action !== "stop") throw new Error("Invalid watch action");
  const directory = await realpath(cwd);
  const root = objectRoot(directory);
  return serialize(directory, async () => {
    const previous = await readWatch(directory, objectKey);
    const sameOwner = previous?.owner.harness === owner.harness && previous.owner.sessionId === owner.sessionId
      && previous.owner.sessionFile === owner.sessionFile;
    if (previous?.active && !sameOwner) throw new Error("Stop the recorded watcher in its base session before taking over");
    if (action !== "start" && (!previous || !sameOwner)) throw new Error("This session does not own the watcher");
    if (action === "save" && !previous?.active) throw new Error("The watcher is stopped");
    const slug = previous?.slug ?? input.slug;
    if (typeof slug !== "string" || !slugPattern.test(slug)) throw new Error("Choose an object slug using lowercase letters, digits, dots, underscores or hyphens");
    const checkpoint = { ...previous?.checkpoint };
    if (action === "start" && !previous?.active) delete checkpoint.watchId;
    Object.assign(checkpoint, checkpointFields(input.checkpoint));
    const state: WatchState = { version: 1, objectKey, slug, cwd: directory, owner, active: action !== "stop", checkpoint };
    await objectDirectory(root, true);
    const dir = join(root, slug);
    let staging: string | undefined;
    if (previous) {
      if (!await objectDirectory(dir)) throw new Error("The discussions directory disappeared");
    } else {
      const occupied = await lstat(dir).catch((error) => { if (!missing(error)) throw error; });
      if (occupied) throw new Error("The object slug is already in use");
      staging = await mkdtemp(join(root, ".new-object-"));
    }
    const target = staging ?? dir;
    const temp = join(target, `.session-${randomUUID()}.tmp`);
    try {
      const file = await open(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      try {
        await file.writeFile(JSON.stringify(state) + "\n");
        await file.sync();
      } finally { await file.close(); }
      await rename(temp, join(target, "session.json"));
      if (staging) await rename(staging, dir);
    } finally {
      const remove = (path: string) => unlink(path).catch((error) => { if (!missing(error)) throw error; });
      await remove(temp);
      if (staging) {
        await remove(join(staging, "session.json"));
        await rmdir(staging).catch((error) => { if (!missing(error)) throw error; });
      }
    }
    return state;
  });
}
