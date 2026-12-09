import { readFile, realpath } from "node:fs/promises";
import { delimiter, dirname } from "node:path";
import { parseSessionEntries, SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DiscussionStore, readWatch, type TopicData, type WatchState } from "./skill-runtime.ts";
import { displayText } from "./panel.ts";
import { nativeFork, sessionHeader } from "./sessions.ts";

type LaunchTarget = { terminal?: string; argv: string[]; program: "pi"; session: string };

export async function openPiTopic(cwd: string, objectKey: string, id: string): Promise<LaunchTarget> {
  const store = new DiscussionStore(cwd);
  const watch = await readWatch(store.cwd, objectKey);
  const topic = await store.read(id);
  if (watch?.owner.harness !== "pi" || topic.objectKey !== objectKey) {
    throw new Error("Для темы не найдена базовая Pi-сессия");
  }
  return piTarget(store, topic, watch);
}

function pidIsAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function piTarget(store: DiscussionStore, topic: TopicData, watch: WatchState): Promise<LaunchTarget> {
  let binding = topic.sessions.find((session) => session.role === "primary") ?? topic.sessions[0];
  if (!binding) {
    const file = watch.owner.sessionFile;
    if (!file) throw new Error("У объекта нет файла базовой Pi-сессии");
    const header = await sessionHeader(file);
    if (header.id !== watch.owner.sessionId || await realpath(header.cwd) !== store.cwd) {
      throw new Error("Базовая Pi-сессия не совпадает с текущей директорией и сохранённым ID");
    }
    const entries = parseSessionEntries(await readFile(file, "utf8"));
    const snapshot = SessionManager.inMemory(store.cwd, undefined, entries);
    if (snapshot.getHeader()?.id !== header.id) throw new Error("Файл базовой Pi-сессии изменился при чтении");
    const leaf = snapshot.getLeafId();
    if (!leaf) throw new Error("В базовой Pi-сессии ещё нет сохранённой истории");
    const context = { sessionManager: {
      getSessionFile: () => file,
      getHeader: () => snapshot.getHeader(),
      getEntries: () => snapshot.getEntries(),
    } } as ExtensionContext;
    binding = { ...await nativeFork(context, leaf, topic), role: "primary" };
    await store.bind(topic.id, binding);
  }

  const header = await sessionHeader(binding.sessionFile);
  if (header.id !== binding.sessionId || await realpath(header.cwd) !== store.cwd) throw new Error("Сохранённая Pi-сессия не совпадает с привязкой темы");
  const launch = binding.launch;
  let terminal: string | undefined;
  if (launch?.pid && pidIsAlive(launch.pid)) {
    if (launch.backend !== "herdr-app" || !launch.pane) throw new Error("Pi-сессия уже открыта в другом терминальном приложении");
    terminal = launch.pane;
  } else if (launch && !launch.pid) {
    throw new Error("Предыдущий запуск Pi ещё не подтверждён. Проверьте уже открытый терминал.");
  }

  const name = displayText(topic.title).trim().slice(0, 120) || topic.id;
  const path = [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter);
  return {
    program: "pi", terminal, session: binding.sessionFile,
    argv: ["/usr/bin/env", `PATH=${path}`, "pi", "--session", binding.sessionFile, "--name", name],
  };
}
