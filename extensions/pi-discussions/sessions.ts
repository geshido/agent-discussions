import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";
import { SessionManager, withFileMutationQueue, type ExtensionAPI, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import type { DiscussionStore } from "./store.ts";
import type { BindingData, TopicData } from "./model.ts";
import { discussionMessage, INCOMING_TYPE } from "./context.ts";
import { displayText } from "./panel.ts";

type Env = Record<string, string | undefined>;
export interface SessionDependencies {
  env: Env; pid: number;
  alive(pid: number): boolean;
  fork(ctx: ExtensionContext, leaf: string, topic: TopicData): Promise<{ sessionFile: string; sessionId: string }>;
}
export async function sessionHeader(file: string): Promise<{ id: string; cwd: string }> {
  if (!isAbsolute(file)) throw new Error("Путь Pi-сессии должен быть абсолютным");
  const stat = await lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error("Небезопасный файл Pi-сессии");
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const buffer = Buffer.alloc(16384);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const line = buffer.subarray(0, bytesRead).toString("utf8").split("\n")[0];
    const header = JSON.parse(line);
    if (header.type !== "session" || typeof header.id !== "string" || !header.id || typeof header.cwd !== "string" || !isAbsolute(header.cwd)) throw new Error("Неверный header Pi-сессии");
    return header;
  } finally { await handle.close(); }
}
// Work on the native fork's linear path, after Pi has relocated its bookmarks.
function withoutDiscussionPackets(entries: SessionEntry[]): SessionEntry[] {
  const removed = new Set(entries.filter((e) => e.type === "custom_message" && e.customType === INCOMING_TYPE).map((e) => e.id));
  if (!removed.size) return entries;
  for (const entry of entries) {
    if ((entry.type === "label" || entry.type === "context_edit") && removed.has(entry.targetId)) removed.add(entry.id);
  }
  // A compaction may start retaining context at an omitted packet. Start at the
  // next surviving entry so the ordinary messages in its kept tail aren't lost.
  const successors = new Map<string, string>();
  let next: string | undefined;
  for (const entry of [...entries].reverse()) {
    if (!removed.has(entry.id)) next = entry.id;
    else if (next) successors.set(entry.id, next);
  }
  let parentId: string | null = null;
  return entries.filter((e) => !removed.has(e.id)).map((entry) => {
    const copy = { ...entry, parentId };
    parentId = entry.id;
    if (copy.type === "compaction") copy.firstKeptEntryId = successors.get(copy.firstKeptEntryId) ?? copy.firstKeptEntryId;
    return copy;
  });
}

export async function nativeFork(ctx: ExtensionContext, leaf: string, topic?: TopicData): Promise<{ sessionFile: string; sessionId: string }> {
  const original = ctx.sessionManager.getSessionFile(), header = ctx.sessionManager.getHeader();
  if (!original || !header) throw new Error("Нет исходного sessionFile/header для fork");
  const snapshot = structuredClone([header, ...ctx.sessionManager.getEntries()]);
  if (!snapshot.slice(1).some((entry: any) => entry.id === leaf)) throw new Error("Выбранный checkpoint отсутствует в snapshot");
  let fork = SessionManager.inMemory(header.cwd, undefined, snapshot);
  const selected = fork.getBranch(leaf).filter((entry) => entry.type !== "label").map((entry) => entry.id);
  // Native branching recreates labels with new IDs at the end and re-chains message parents.
  // The final leaf may therefore be a NEW label, even when the selected checkpoint was a message.
  fork.createBranchedSession(leaf);
  const branch = fork.getBranch();
  if (JSON.stringify(branch.filter((entry) => entry.type !== "label").map((entry) => entry.id)) !== JSON.stringify(selected)
    || branch.length !== fork.getEntries().length) throw new Error("Native fork не сохранил выбранную ветку checkpoint");
  const branched = { ...fork.getHeader()!, parentSession: original };
  const parent = dirname(original), stat = await lstat(parent);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Небезопасный каталог Pi-сессий");
  const canonicalParent = await realpath(parent);
  const file = join(canonicalParent, `${branched.timestamp.replace(/[:.]/g, "-")}_${branched.id}.jsonl`);
  if (topic) {
    const inherited = fork.getEntries();
    const cleaned = withoutDiscussionPackets(inherited);
    if (cleaned !== inherited) fork = SessionManager.inMemory(header.cwd, undefined, [branched, ...cleaned]);
    const seed = discussionMessage(topic, file, branched.id);
    fork.appendCustomMessageEntry(seed.customType, seed.content, seed.display, seed.details);
  }
  const output = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await output.writeFile([branched, ...fork.getEntries()].map((e) => JSON.stringify(e)).join("\n") + "\n"); await output.sync(); }
  finally { await output.close(); }
  return { sessionFile: file, sessionId: branched.id };
}
const defaults: SessionDependencies = {
  env: process.env, pid: process.pid, fork: nativeFork,
  alive(pid) { try { process.kill(pid, 0); return true; } catch (e: any) { if (e.code === "ESRCH") return false; throw new Error("Не удалось проверить PID; повторный запуск заблокирован"); } },
};
export class DiscussionSessions {
  private stableLeaf?: string | null;
  private stopped = false;
  stop(): void { this.stopped = true; }
  private ensureLive(): void { if (this.stopped) throw new Error("Сессия закрывается; новый запуск обсуждения отменён"); }
  constructor(private pi: ExtensionAPI, private store: DiscussionStore, private dependencies: SessionDependencies = defaults) {}
  checkpoint(ctx: ExtensionContext): void { this.stableLeaf = ctx.isIdle() ? ctx.sessionManager.getLeafId() : this.stableLeaf; }
  beforeRun(ctx: ExtensionContext): void { this.stableLeaf = ctx.sessionManager.getLeafId(); }
  private location(): { backend: "rex" | "herdr"; pane: string } {
    const env = this.dependencies.env;
    if (env.HERDR_ENV === "1" && env.HERDR_PANE_ID) return { backend: "herdr", pane: env.HERDR_PANE_ID };
    if (env.REX_BLOCK) {
      if (env.REX_SERVER && !env.REX_SERVER.startsWith("unix://")) throw new Error("Обсуждения требуют локальный Rex: файлы Pi-сессий локальные");
      return { backend: "rex", pane: env.REX_BLOCK };
    }
    throw new Error("Открытие требует TUI внутри локального Rex или Herdr");
  }
  private async command(backend: "rex" | "herdr", args: string[]): Promise<string> {
    this.ensureLive();
    const result = await this.pi.exec(backend, backend === "rex" ? ["--autostart=false", ...args] : args, { timeout: 30000, maxBuffer: 1024 * 1024 });
    this.ensureLive();
    if (result.code !== 0) throw new Error(`${backend}: ${displayText(result.stderr || result.stdout || `exit ${result.code}`).slice(0, 2000)}`);
    return result.stdout;
  }
  /** Only an exact file+header ID binding can register. Inherited cwd/env never binds /side. */
  async register(ctx: ExtensionContext): Promise<void> {
    const file = ctx.sessionManager.getSessionFile(), id = ctx.sessionManager.getHeader()?.id;
    if (!file || !id) return;
    // The same Pi PID can switch to a different session. Its old pane then has a new occupant
    // despite identical OS PID/cwd; remove obsolete registrations before accepting reuse.
    for (const topic of await this.store.all()) for (const binding of topic.sessions) {
      if (binding.launch?.pid === this.dependencies.pid && (binding.sessionFile !== file || binding.sessionId !== id)) {
        this.ensureLive();
        await this.store.changeBinding(topic.id, binding.sessionFile, (b) => { if (b.launch?.pid === this.dependencies.pid) delete b.launch; });
      }
    }
    const owned = await this.store.binding(file, id);
    if (!owned) return;
    this.ensureLive();
    let location;
    const env = this.dependencies.env;
    if (env.HC_TERMINAL_ID && env.HC_TERMINAL_SOCKET) location = { backend: "herdr-app" as const, pane: env.HC_TERMINAL_ID };
    else {
      try { location = this.location(); } catch { return; }
    }
    await this.store.changeBinding(owned.topic.id, file, (binding) => {
      if (binding.launch?.pid && binding.launch.pid !== this.dependencies.pid && this.dependencies.alive(binding.launch.pid)) throw new Error("Эта тема уже зарегистрирована в другом живом Pi; запуск не подтверждён");
      binding.launch = { ...binding.launch, state: "running", backend: location.backend, pane: location.pane, token: binding.launch?.token ?? randomUUID(), pid: this.dependencies.pid, registeredAt: Date.now() };
    });
  }
  async release(ctx: ExtensionContext): Promise<void> {
    const file = ctx.sessionManager.getSessionFile(), id = ctx.sessionManager.getHeader()?.id;
    if (!file || !id) return;
    const owned = await this.store.binding(file, id);
    if (owned?.binding.launch?.pid === this.dependencies.pid) {
      await this.store.changeBinding(owned.topic.id, file, (binding) => { if (binding.launch?.pid === this.dependencies.pid) delete binding.launch; });
    }
  }
  private async focus(binding: BindingData, cwd: string): Promise<boolean> {
    const launch = binding.launch;
    if (!launch) return false;
    if (!launch.pid) throw new Error("Предыдущий split/start не подтверждён дочерним Pi. Не повторяю запуск. Проверьте pane и возобновите сохранённый файл вручную.");
    if (!this.dependencies.alive(launch.pid)) return false;
    if (!launch.pane) throw new Error("Живой PID без подтверждённого pane; повторный запуск заблокирован");
    if (launch.backend === "rex") {
      // A full block ID resolves its current session even after moving its tab.
      const process = JSON.parse(await this.command("rex", ["block", "call", "-s", launch.pane, "-b", launch.pane, "process"]));
      const candidates = [process.child, process.foreground, ...(process.ancestors ?? [])];
      const occupant = candidates.find((p) => p?.pid === launch.pid);
      if (process.last_exit !== null || !occupant || typeof occupant.cwd !== "string" || await realpath(occupant.cwd) !== await realpath(cwd) || !/pi(?:$|[ /])|pi-coding-agent/.test(`${occupant.script ?? ""} ${occupant.argv0 ?? ""}`)) throw new Error("Rex pane не подтверждает зарегистрированный Pi PID/cwd; повторный запуск заблокирован");
      await this.command("rex", ["focus", "-s", launch.pane, launch.pane]);
      return true;
    }
    if (launch.backend === "herdr-app") {
      const result = await this.pi.exec("herdr-app", ["do", "pane.focus", JSON.stringify({ terminal: launch.pane })], { timeout: 5000 });
      if (result.code !== 0) throw new Error(displayText(result.stderr || result.stdout || "Herdr App не нашёл терминал темы"));
      return true;
    }
    if (!launch.agent) throw new Error("Нет имени Herdr agent для проверки живого occupant");
    const agent = JSON.parse(await this.command("herdr", ["agent", "get", launch.agent]))?.result?.agent;
    if (agent?.pane_id !== launch.pane || agent?.pid !== launch.pid) throw new Error("Herdr не подтвердил pane+PID; повторный запуск заблокирован");
    // Herdr is unavailable in the development environment. Detect advertised grammar at runtime;
    // never guess a control command when the installed version cannot confirm it.
    const help = await this.command("herdr", ["pane", "focus", "--help"]);
    if (!/pane focus\s+(?:<[^>]*pane[^>]*>|PANE)/i.test(help)) throw new Error("Эта версия Herdr не подтвердила CLI pane focus; сфокусируйте pane вручную");
    await this.command("herdr", ["pane", "focus", launch.pane]);
    return true;
  }
  private async markOpenedRead(id: string, ctx: ExtensionContext): Promise<void> {
    try { await this.store.markRead(id); }
    catch (error) {
      if (!this.stopped) ctx.ui.notify(`Обсуждение открыто, но не отмечено прочитанным: ${displayText((error as Error).message)}`, "warning");
    }
  }
  async open(id: string, ctx: ExtensionContext, sessionIndex = 0): Promise<void> {
    this.ensureLive();
    if (ctx.mode !== "tui") throw new Error("Открытие обсуждений требует TUI");
    await withFileMutationQueue(join(this.store.root, ".open-requests"), async () => {
      this.ensureLive();
      const location = this.location();
      const topic = await this.store.read(id);
      this.ensureLive();
      const ordered = [...topic.sessions].sort((a, b) => Number(b.role === "primary") - Number(a.role === "primary"));
      let binding = ordered[sessionIndex];
      if (sessionIndex && !binding) throw new Error("Связанная сессия не найдена");
      if (!binding) {
        const leaf = ctx.isIdle() ? ctx.sessionManager.getLeafId() : this.stableLeaf;
        if (!leaf) throw new Error("Нет устойчивого checkpoint; дождитесь завершения первого ответа");
        const fork = await this.dependencies.fork(ctx, leaf, topic);
        binding = { ...fork, role: "primary" };
        await this.store.bind(topic.id, binding);
      }
      const header = await sessionHeader(binding.sessionFile);
      if (header.id !== binding.sessionId || await realpath(header.cwd) !== await realpath(ctx.cwd)) throw new Error("Файл/ID/cwd сессии не совпадает с привязкой; запуск заблокирован");
      if (await this.focus(binding, ctx.cwd)) {
        await this.markOpenedRead(topic.id, ctx);
        return;
      }
      // Geometry discovery is read-only and may fail before any launch marker/split.
      let direction = "right";
      if (location.backend === "rex") {
        const size = JSON.parse(await this.command("rex", ["block", "call", "-s", location.pane, "-b", location.pane, "size"]));
        if (!Number.isFinite(size.columns) || size.columns <= 0) throw new Error("Rex не вернул ширину pane");
        direction = size.columns >= 120 ? "right" : "below";
      } else {
        const panes = JSON.parse(await this.command("herdr", ["pane", "layout", "--pane", location.pane]))?.result?.layout?.panes;
        const width = panes?.find((p: any) => p.pane_id === location.pane)?.rect?.width;
        if (!Number.isFinite(width)) throw new Error("Herdr не вернул геометрию pane");
        direction = width >= 120 ? "right" : "down";
      }
      this.ensureLive();
      const file = binding.sessionFile, token = randomUUID();
      await this.store.changeBinding(topic.id, file, (b) => { b.launch = { state: "starting", token, backend: location.backend }; });
      try {
        let pane: string, agent: string | undefined;
        const title = displayText(topic.title).trim();
        const name = Array.from(title).slice(0, 200).join("") || topic.id;
        const shortTitle = Array.from(name).slice(0, 52).join("");
        const label = `Тема: ${shortTitle}${shortTitle === name ? "" : "…"} · ${topic.id.slice(2, 10)}`;
        if (location.backend === "rex") {
          const result = JSON.parse(await this.command("rex", ["split", "-s", location.pane, "-b", location.pane, "--split", direction, "-c", ctx.cwd, "--shell=none", "--label", label, "--focus=true", "--json", "--", "pi", "--session", file, "--name", name]));
          pane = result.block_ids?.[0];
          if (typeof pane !== "string" || !pane || pane === location.pane) throw new Error("Split не вернул новый block ID");
        } else {
          pane = JSON.parse(await this.command("herdr", ["pane", "split", "--pane", location.pane, "--direction", direction, "--cwd", ctx.cwd]))?.result?.pane?.pane_id;
          if (typeof pane !== "string" || !pane || pane === location.pane) throw new Error("Split не вернул новый pane ID");
          agent = `discuss_${token.replaceAll("-", "").slice(0, 24)}`;
          await this.store.changeBinding(topic.id, file, (b) => { if (b.launch) Object.assign(b.launch, { pane, agent }); });
          await this.command("herdr", ["agent", "start", agent, "--kind", "pi", "--pane", pane, "--", "--session", file, "--name", name]);
          try { await this.command("herdr", ["pane", "rename", pane, label]); }
          catch (error) {
            if (!this.stopped) ctx.ui.notify(`Не удалось подписать pane: ${displayText((error as Error).message)}`, "warning");
          }
        }
        await this.store.changeBinding(topic.id, file, (b) => {
          if (!b.launch) throw new Error("Launch marker исчез");
          if (b.launch.pid && b.launch.pane !== pane) throw new Error("Дочерний Pi зарегистрирован в другом pane");
          Object.assign(b.launch, { pane, ...(agent ? { agent } : {}) });
        });
        ctx.ui.notify(`Обсуждение: ${pane}. Ожидается регистрация дочернего Pi; запрос к модели не запускался.`, "info");
      } catch (error) {
        await this.store.changeBinding(topic.id, file, (b) => { if (b.launch && b.launch.token === token && !b.launch.pid) b.launch.state = "uncertain"; });
        throw new Error(`${(error as Error).message} Сессия сохранена: ${file}. Повторный split без подтверждения не выполняется.`);
      }
      await this.markOpenedRead(topic.id, ctx);
    });
  }
}
