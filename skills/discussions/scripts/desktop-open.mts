import { execFile, spawn } from "node:child_process";
import { mkdir, realpath, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import type { TopicData } from "./model.mts";
import { displayText } from "./presentation.mts";
import type { DiscussionStore } from "./store.mts";
import { readWatch, sessionPath, type WatchState } from "./watch-state.mts";

type LaunchTarget = { terminal?: string; argv: string[]; program: "pi" | "codex"; session: string };
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const exec = promisify(execFile);

async function piTarget(cwd: string, objectKey: string, id: string): Promise<LaunchTarget> {
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  const adapter = join(agentDir, "extensions", "pi-discussions", "desktop-open.cjs");
  try {
    const { stdout } = await exec(process.execPath, [adapter, objectKey, id], {
      cwd, timeout: 40000, env: { ...process.env, DISCUSSIONS_SKILL_DIR: dirname(import.meta.dirname) },
    });
    return JSON.parse(stdout);
  } catch (error) {
    const failure = error as Error & { stderr?: string };
    if (failure.stderr?.includes("Cannot find module '" + adapter + "'")) {
      throw new Error("Для открытия Pi-темы установите расширение pi-discussions");
    }
    throw new Error(failure.stderr?.trim() || failure.message);
  }
}

async function withCodex<T>(cwd: string, operation: (request: (method: string, params: object) => Promise<any>) => Promise<T>): Promise<T> {
  const child = spawn("codex", ["app-server", "--listen", "stdio://"], { cwd, stdio: ["pipe", "pipe", "pipe"] });
  const reader = createInterface({ input: child.stdout });
  let sequence = 0;
  let stderr = "";
  let pending: { id: number; resolve(value: any): void; reject(error: Error): void } | undefined;
  let failure: Error | undefined;
  const fail = (error: Error) => { failure = error; pending?.reject(error); };
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-2000); });
  child.on("error", fail);
  child.stdin.on("error", fail);
  child.on("exit", () => fail(new Error(displayText(stderr).trim() || "Codex app-server завершился")));
  reader.on("line", (line) => {
    let reply: any;
    try { reply = JSON.parse(line); } catch { return; }
    if (!pending || reply.id !== pending.id || reply.method) return;
    if (reply.error) pending.reject(new Error(String(reply.error.message ?? "Ошибка Codex app-server")));
    else pending.resolve(reply.result);
  });
  const send = (packet: object) => child.stdin.write(JSON.stringify(packet) + "\n");
  const request = async (method: string, params: object) => {
    if (failure) throw failure;
    const id = ++sequence;
    const deadline = setTimeout(() => fail(new Error(`Codex app-server: превышено время ожидания ${method}`)), 12000);
    try {
      return await new Promise((resolve, reject) => {
        pending = { id, resolve, reject };
        send({ jsonrpc: "2.0", id, method, params });
      });
    } finally { clearTimeout(deadline); pending = undefined; }
  };
  try {
    await request("initialize", {
      clientInfo: { name: "herdr-discussions", version: "1" },
      capabilities: { experimentalApi: true, explicitGatewayOauth: true },
    });
    send({ jsonrpc: "2.0", method: "initialized" });
    return await operation(request);
  } finally {
    reader.close();
    child.stdin.end();
    child.kill();
  }
}

async function codexTarget(store: DiscussionStore, topic: TopicData, watch: WatchState): Promise<LaunchTarget> {
  const bound = topic.codexThreadIds?.[0];
  const base = watch.owner.sessionId;
  if (!uuid.test(bound ?? base)) throw new Error("Некорректный ID сессии Codex");
  const threadId = await withCodex(store.cwd, async (request) => {
    const existing = (await request("thread/read", { threadId: bound ?? base, includeTurns: false }))?.thread;
    if (existing?.id !== (bound ?? base) || typeof existing.cwd !== "string" || await realpath(existing.cwd) !== store.cwd) {
      throw new Error("Codex не подтвердил сессию для текущей рабочей директории");
    }
    if (bound) return bound;
    const fork = (await request("thread/fork", {
      threadId: base, cwd: store.cwd, excludeTurns: true, deferGoalContinuation: true,
    }))?.thread;
    if (typeof fork?.id !== "string" || !uuid.test(fork.id) || fork.id === base) throw new Error("Codex не вернул ID нового форка");
    await store.bindCodex(topic.id, fork.id);
    await request("thread/inject_items", {
      threadId: fork.id,
      items: [{ type: "message", role: "user", content: [{
        type: "input_text",
        text: `Этот чат привязан к теме ${topic.id} в ` +
          `./discussions/${watch.slug}/. По следующему поручению пользователя прочитай актуальную тему через скилл discussions.`,
      }] }],
    });
    return fork.id;
  });
  return { program: "codex", session: threadId, argv: ["codex", "--no-daemon", "resume", threadId] };
}

export async function desktopTarget(store: DiscussionStore, objectKey: string, id: string): Promise<LaunchTarget> {
  const watch = await readWatch(store.cwd, objectKey);
  if (!watch) throw new Error("Для темы не найдена базовая сессия");
  const topic = await store.read(id);
  if (topic.objectKey !== objectKey) throw new Error("Тема принадлежит другому объекту");
  const lock = join(dirname(sessionPath(store.cwd, watch.slug)), `.open-${topic.id}`);
  try { await mkdir(lock, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Эта тема уже открывается в другом окне");
    throw error;
  }
  try {
    const current = await store.read(topic.id);
    return watch.owner.harness === "pi" ? await piTarget(store.cwd, watch.objectKey, current.id) : await codexTarget(store, current, watch);
  } finally { await rmdir(lock); }
}
