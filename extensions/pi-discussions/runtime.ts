import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DiscussionStore } from "./store.ts";
import { DiscussionSessions } from "./sessions.ts";
import { discussionContext, type DiscussionContextState } from "./context.ts";
import { registerDiscussionTools } from "./tools.ts";
import { displayText, type DiscussionSource, type DiscussionSummary } from "./panel.ts";

export function discussionRuntime(pi: ExtensionAPI) {
  let state: { store: DiscussionStore; sessions: DiscussionSessions; ctx: ExtensionContext; context: DiscussionContextState; unsubscribe?: () => void } | undefined;
  const listeners = new Set<() => void>();
  const source: DiscussionSource = {
    list: () => state?.store.list() ?? [],
    messages: (id) => state?.store.messages(id) ?? [],
    subscribe: (callback) => { listeners.add(callback); return () => listeners.delete(callback); },
  };
  const get = (ctx: ExtensionContext) => {
    if (!state || state.ctx.cwd !== ctx.cwd) throw new Error("Хранилище обсуждений не запущено для текущего cwd");
    return state;
  };
  const stop = async (ctx?: ExtensionContext) => {
    const previous = state; state = undefined;
    previous?.sessions.stop(); previous?.unsubscribe?.(); previous?.store.stop();
    if (previous && ctx) {
      try { await previous.sessions.release(ctx); }
      catch (error) { if (ctx.hasUI) ctx.ui.notify(`Не удалось снять регистрацию темы: ${displayText((error as Error).message)}`, "error"); }
    }
  };
  pi.on("session_shutdown", async (_event, ctx) => stop(ctx));
  pi.on("session_start", async (_event, ctx) => {
    await stop();
    let lastError = "";
    const store = new DiscussionStore(ctx.cwd, (error) => {
      if (error !== lastError && ctx.hasUI) ctx.ui.notify(`Темы: ${displayText(error)}`, "error");
      lastError = error;
    });
    const current = { ctx, store, sessions: new DiscussionSessions(pi, store), context: {} as DiscussionContextState, unsubscribe: undefined as (() => void) | undefined };
    state = current;
    current.unsubscribe = store.subscribe(() => { for (const callback of listeners) callback(); });
    await store.start();
    if (state !== current) return;
    const file = ctx.sessionManager.getSessionFile(), sessionId = ctx.sessionManager.getHeader()?.id;
    if (file && sessionId) {
      try {
        const owned = await store.binding(file, sessionId);
        if (owned) current.context.binding = { file, sessionId, topicId: owned.topic.id };
      } catch (error) { if (ctx.hasUI) ctx.ui.notify(`Привязка темы недоступна: ${displayText((error as Error).message)}`, "error"); }
    }
    current.sessions.checkpoint(ctx);
    if (ctx.mode === "tui") {
      try { await current.sessions.register(ctx); }
      catch (error) { ctx.ui.notify(`Регистрация обсуждения: ${displayText((error as Error).message)}`, "error"); }
    }
  });
  pi.on("before_agent_start", async (event, ctx) => {
    const current = get(ctx);
    current.sessions.beforeRun(ctx);
    return await discussionContext(current.store, event, ctx, current.context);
  });
  for (const name of ["agent_settled", "session_tree", "session_compact"] as const) pi.on(name, (_event, ctx) => get(ctx).sessions.checkpoint(ctx));
  registerDiscussionTools(pi, (ctx) => get(ctx).store);

  return {
    source,
    resolve: async (id: string, ctx: ExtensionContext) => (await get(ctx).store.read(id)).id,
    open: (id: string, ctx: ExtensionContext) => get(ctx).sessions.open(id, ctx),
    markRead: async (id: string, ctx: ExtensionContext) => { await get(ctx).store.markRead(id); },
    setStatus: async (id: string, status: DiscussionSummary["status"], ctx: ExtensionContext) => {
      await get(ctx).store.update(id, { status });
    },
    setArchived: async (id: string, archived: boolean, ctx: ExtensionContext) => {
      await get(ctx).store.update(id, { archived });
    },
    async command(args: string, ctx: ExtensionContext): Promise<boolean> {
      const [action, id, ...rest] = args.trim().split(/\s+/);
      const current = get(ctx);
      if (action === "new") {
        const title = args.trim().slice(3).trim();
        if (!title) throw new Error("/discussions new <название>");
        const topic = await current.store.create(title);
        ctx.ui.notify(`Создана ${topic.id}. /discuss ${topic.id}`, "info");
      } else if (action === "status") {
        const status = rest.length === 0 ? id : rest[0];
        const usage = "/discussions status [id] open|deferred|done|archived";
        if (rest.length > 1 || (status !== "open" && status !== "deferred" && status !== "done" && status !== "archived")) {
          throw new Error(usage);
        }
        let target = id;
        if (rest.length === 0) {
          const file = ctx.sessionManager.getSessionFile(), sessionId = ctx.sessionManager.getHeader()?.id;
          const binding = file && sessionId ? await current.store.binding(file, sessionId) : undefined;
          if (!binding) throw new Error(`Эта сессия не привязана к теме. Укажите ID: ${usage}`);
          target = binding.topic.id;
        }
        await current.store.update(target, status === "archived" ? { archived: true } : { status });
        ctx.ui.notify(status === "archived" ? "Тема перемещена в архив" : "Статус темы сохранён", "info");
      } else if (action === "read") {
        if (!id || rest.length) throw new Error("/discussions read <id>");
        await current.store.markRead(id);
        ctx.ui.notify("Тема отмечена прочитанной", "info");
      } else if (action === "archive" || action === "restore") {
        if (!id || rest.length) throw new Error(`/discussions ${action} <id>`);
        const archived = action === "archive";
        await current.store.update(id, { archived });
        ctx.ui.notify(archived ? "Тема перемещена в архив" : "Тема возвращена из архива", "info");
      } else if (action === "sessions") {
        const topic = await current.store.read(id);
        const sessions = [...topic.sessions].sort((a, b) => Number(b.role === "primary") - Number(a.role === "primary"));
        ctx.ui.notify(sessions.map((s, i) => `${i}: ${s.role} ${s.sessionFile}`).join("\n") || "Сессий пока нет", "info");
      } else if (action === "related") {
        const index = Number(rest[0]);
        if (!id || !Number.isSafeInteger(index) || index < 1 || rest.length !== 1) throw new Error("/discussions related <id> <номер от 1>");
        await current.sessions.open(id, ctx, index);
      } else if (action === "refresh") await current.store.refresh();
      else return false;
      return true;
    },
  };
}
