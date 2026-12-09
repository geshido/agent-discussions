import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DiscussionsPanel, displayText, STORE_ERROR_ID, type DiscussionSource, type DiscussionSummary } from "./panel.ts";
import { FullscreenDiscussionsAdapter } from "./fullscreen-adapter.ts";
import { discussionRuntime } from "./runtime.ts";

const WIDGET_KEY = "pi-discussions:layout-observer";
const STATUS_KEY = "pi-discussions";

function footerStatus(items: readonly DiscussionSummary[]): string | undefined {
  const counts = { open: 0, deferred: 0, done: 0 };
  let total = 0, unread = 0;
  for (const item of items) {
    if (item.id === STORE_ERROR_ID || item.archived) continue;
    total++;
    counts[item.status]++;
    if (item.unread) unread++;
  }
  if (!total) return;
  return [
    `Темы: ${total}`,
    counts.open && `${counts.open} откр.`,
    counts.deferred && `${counts.deferred} отл.`,
    counts.done && `${counts.done} зав.`,
    unread && `${unread} непроч.`,
  ].filter(Boolean).join(" · ");
}
export interface DiscussionsDependencies {
  source: DiscussionSource;
  open(id: string, ctx: ExtensionContext): Promise<void> | void;
  markRead?(id: string, ctx: ExtensionContext): Promise<void> | void;
  setStatus?(id: string, status: DiscussionSummary["status"], ctx: ExtensionContext): Promise<void> | void;
  setArchived?(id: string, archived: boolean, ctx: ExtensionContext): Promise<void> | void;
  command?(args: string, ctx: ExtensionContext): Promise<boolean>;
  resolve?(id: string, ctx: ExtensionContext): Promise<string>;
}

/** Connects the discussion UI to the file store and session service. */
export function registerDiscussions(pi: ExtensionAPI, dependencies: DiscussionsDependencies): void {
  let adapter: FullscreenDiscussionsAdapter | undefined;
  let sidebar: DiscussionsPanel | undefined;
  let unsubscribe: (() => void) | undefined;
  let active = false;
  let opening = false;
  let closeTemporary: (() => void) | undefined;
  let temporary = false;
  let temporaryRender: (() => void) | undefined;

  const open = async (id: string, ctx: ExtensionContext) => {
    if (!active || opening) return;
    opening = true;
    try {
      if (dependencies.resolve) id = await dependencies.resolve(id, ctx);
      else if (!dependencies.source.list().some((item) => item.id === id)) throw new Error(`Тема не найдена: ${id}`);
      await dependencies.open(id, ctx);
    }
    catch (error) {
      if (active) ctx.ui.notify(`Не удалось открыть тему: ${displayText(error instanceof Error ? error.message : String(error))}`, "error");
    } finally { opening = false; }
  };

  const markRead = async (id: string, ctx: ExtensionContext) => {
    if (!active) return;
    try { await dependencies.markRead?.(id, ctx); }
    catch (error) {
      if (active) ctx.ui.notify(`Не удалось отметить тему прочитанной: ${displayText(error instanceof Error ? error.message : String(error))}`, "error");
    }
  };

  const previewActions = (ctx: ExtensionContext) => ({
    markRead: (id: string) => { void markRead(id, ctx); },
    setStatus: dependencies.setStatus ? async (id: string, status: DiscussionSummary["status"]) => {
      if (!active) return;
      try { await dependencies.setStatus?.(id, status, ctx); }
      catch (error) {
        if (active) ctx.ui.notify(`Не удалось изменить статус темы: ${displayText(error instanceof Error ? error.message : String(error))}`, "error");
      }
    } : undefined,
    setArchived: dependencies.setArchived ? async (id: string, archived: boolean) => {
      if (!active) return;
      try { await dependencies.setArchived?.(id, archived, ctx); }
      catch (error) {
        if (active) ctx.ui.notify(`Не удалось ${archived ? "архивировать тему" : "вернуть тему из архива"}: ${displayText(error instanceof Error ? error.message : String(error))}`, "error");
      }
    } : undefined,
  });

  const stop = () => {
    active = false;
    closeTemporary?.();
    closeTemporary = undefined;
    unsubscribe?.();
    unsubscribe = undefined;
    adapter?.dispose();
    adapter = undefined;
    sidebar = undefined;
  };

  pi.on("session_shutdown", () => stop());
  pi.on("session_start", (_event, ctx) => {
    stop();
    active = true;
    if (ctx.mode !== "tui") return;
    let requestRender: (() => void) | undefined;
    let status: string | undefined;
    const updateStatus = () => {
      const next = footerStatus(dependencies.source.list());
      if (next === status) return;
      ctx.ui.setStatus(STATUS_KEY, next);
      status = next;
    };
    ctx.ui.setWidget(WIDGET_KEY, (tui, theme) => {
      const panel = sidebar = new DiscussionsPanel(dependencies.source, theme, () => adapter?.height ?? 20, {
        open: (id) => { void open(id, ctx); },
        ...previewActions(ctx),
        leave: () => adapter?.leave(),
        beforeMouseFocus: () => adapter?.captureReturnFocus(),
        hide: () => adapter?.setVisible(false),
        render: () => tui.requestRender(),
        resize: (direction) => adapter?.resize(direction),
      });
      adapter = new FullscreenDiscussionsAdapter(tui, panel, () => {
        ctx.ui.notify("Колонка тем недоступна. /discussions откроет временный список.", "warning");
      });
      adapter.observe();
      requestRender = () => tui.requestRender();
      return adapter.observer();
    });
    updateStatus();
    const unsubscribeSource = dependencies.source.subscribe?.(() => {
      updateStatus();
      if (adapter?.available) requestRender?.();
      temporaryRender?.();
    });
    unsubscribe = () => {
      unsubscribeSource?.();
      if (status !== undefined) ctx.ui.setStatus(STATUS_KEY, undefined);
    };
  });

  pi.registerCommand("discussions", {
    description: "Темы обсуждений: toggle, new, archive, restore, status, read, sessions, related, refresh",
    handler: async (args, ctx) => {
      if (!active) return;
      const arg = args.trim();
      const viewArchive = arg === "archive";
      const view = !arg || viewArchive || arg === "toggle";
      if (!view && dependencies.command) {
        try { if (await dependencies.command(arg, ctx)) return; }
        catch (error) { if (ctx.hasUI) ctx.ui.notify(displayText((error as Error).message), "error"); return; }
      }
      if (!view) {
        ctx.ui.notify("Использование: /discussions [toggle|archive [id]|restore <id>]", "warning");
        return;
      }
      if (ctx.mode !== "tui") {
        if (ctx.hasUI) ctx.ui.notify("Список тем доступен в TUI.", "warning");
        return;
      }
      if (arg === "toggle") {
        adapter?.setVisible(!adapter.shown);
        return;
      }
      if (temporary) return;
      sidebar?.setArchivedView(viewArchive);
      if (adapter?.focus()) return;
      temporary = true;
      try {
        await ctx.ui.custom<void>((tui, theme, _keys, done) => {
          closeTemporary = () => done();
          temporaryRender = () => tui.requestRender();
          return new DiscussionsPanel(dependencies.source, theme,
            () => Math.min(24, Math.max(1, Math.floor(tui.terminal.rows * 0.9))), {
              open: (id) => { done(); void open(id, ctx); },
              ...previewActions(ctx),
              leave: () => done(), hide: () => done(), render: () => tui.requestRender(),
            }, viewArchive);
        }, { overlay: true, overlayOptions: { width: "90%", maxHeight: "90%", anchor: "center" } });
      } finally {
        closeTemporary = undefined;
        temporaryRender = undefined;
        temporary = false;
      }
    },
  });
  pi.registerCommand("discuss", {
    description: "Открыть тему по ID: native fork, resume или focus живого pane",
    handler: async (args, ctx) => {
      const id = args.trim();
      if (!id || /\s/.test(id)) {
        if (ctx.hasUI) ctx.ui.notify("Использование: /discuss <id>", "warning");
        return;
      }
      await open(id, ctx);
    },
  });
}

export default function discussionsExtension(pi: ExtensionAPI): void {
  registerDiscussions(pi, discussionRuntime(pi));
}
