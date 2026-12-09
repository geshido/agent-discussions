import { HStack } from "@earendil-works/pi-tui";
import type { Component, TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import type { DiscussionsPanel } from "./panel.ts";

export const MIN_CHAT_WIDTH = 72;
export const PANEL_WIDTH = 38;
export const MIN_COLUMNS = MIN_CHAT_WIDTH + PANEL_WIDTH;
const MIN_PANEL_WIDTH = 30;
const RESIZE_STEP = 4;

function fitsSidebar({ width, height }: { width: number; height: number }): boolean {
  return width >= MIN_COLUMNS && height >= 10;
}

class DiscussionsLayout extends HStack {
  constructor(nativeRoot: Component, panel: DiscussionsPanel, private sidebarWidth: (width: number) => number,
    terminalWidth: () => number, private onChatPress: () => void) {
    super([{ component: nativeRoot, basis: 0, grow: 1, shrink: 1, minSize: 0 }]);
    this.addChild(panel, { grow: 0, shrink: 0, visible: fitsSidebar });
    // Resolve the preferred size during layout, including the first frame after a terminal resize.
    this.entries[1] = { ...this.entries[1]!, get basis() { return sidebarWidth(terminalWidth()); } };
  }

  override handleMouse(event: TuiMouseEvent): undefined {
    // Fullscreen tries the native children first. Leave unhandled events with Pi so
    // text selection, link clicks and scrolling retain their native behavior.
    const chatWidth = event.width - (fitsSidebar(event) ? this.sidebarWidth(event.width) : 0);
    if (event.type === "press" && event.button === "left" && event.x < chatWidth) this.onChatPress();
    return undefined;
  }
}

/** Undocumented capabilities of Pi 1.5.2. Keep all renderer internals in this file. */
interface RendererCapabilities {
  mode?: string;
  layoutRoot?: Component;
  children?: readonly Component[];
  setLayoutRoot?(root: Component | undefined): void;
  terminal?: { columns: number; rows: number };
  getFocusedComponent?(): Component | null;
  setFocus?(component: Component | null): void;
  requestRender(): void;
}

function canMount(tui: RendererCapabilities): boolean {
  return tui.mode === "fullscreen" && typeof tui.setLayoutRoot === "function"
    && !!tui.layoutRoot && typeof tui.layoutRoot.render === "function"
    && typeof tui.layoutRoot.invalidate === "function"
    && typeof tui.getFocusedComponent === "function" && typeof tui.setFocus === "function"
    && Number.isFinite(tui.terminal?.columns) && Number.isFinite(tui.terminal?.rows);
}

/**
 * No prototype/global patches, polling or competing renderer. A zero-line public widget observes
 * remount/resize renders. Mutations are deferred until the current layout frame has completed.
 * Pi's stable Proxy forwards reads to the current renderer; never cache a bound renderer method.
 */
export class FullscreenDiscussionsAdapter {
  private tui: RendererCapabilities;
  private nativeRoot?: Component;
  private wrapper?: HStack;
  private returnFocus: Component | null = null;
  private queued = false;
  private dead = false;
  private failed = false;
  private visible = false;
  private preferredWidth = PANEL_WIDTH;

  constructor(tui: TUI, private panel: DiscussionsPanel, private onFailure: () => void = () => {}) {
    this.tui = tui as unknown as RendererCapabilities;
  }

  /** The widget must stay mounted while hidden so renderer changes can be observed. */
  observer(): Component & { dispose(): void } {
    return {
      render: () => { this.observe(); return []; },
      invalidate: () => { this.observe(); },
      dispose: () => this.dispose(),
    };
  }

  get shown(): boolean { return this.visible; }
  get available(): boolean {
    return !this.dead && !this.failed && this.visible && canMount(this.tui)
      && fitsSidebar({ width: this.tui.terminal!.columns, height: this.tui.terminal!.rows });
  }
  get height(): number { return Math.max(1, this.tui.terminal?.rows ?? 20); }

  private sidebarWidth(columns: number): number {
    return Math.max(0, Math.min(this.preferredWidth, columns - MIN_CHAT_WIDTH));
  }

  resize(direction: -1 | 1): void {
    if (!this.available || !this.wrapper || this.tui.layoutRoot !== this.wrapper) return;
    const columns = this.tui.terminal!.columns;
    const current = this.sidebarWidth(columns);
    const next = Math.min(columns - MIN_CHAT_WIDTH, Math.max(MIN_PANEL_WIDTH, current + direction * RESIZE_STEP));
    if (current === next) return;
    this.preferredWidth = next;
    this.tui.requestRender();
  }

  observe(): void {
    if (this.dead || this.queued) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      if (!this.dead) this.reconcile();
    });
  }

  reconcile(): void {
    if (this.dead || this.failed) return;
    try {
      // A mode switch clears the old renderer root; a new fullscreen renderer has its own native root.
      if (this.wrapper && this.tui.layoutRoot !== this.wrapper) {
        this.leave();
        this.wrapper = undefined;
        this.nativeRoot = undefined;
      }
      if (!this.available) {
        this.unmount();
        return;
      }
      if (this.wrapper) return;
      this.nativeRoot = this.tui.layoutRoot;
      this.captureReturnFocus();
      this.wrapper = new DiscussionsLayout(this.nativeRoot!, this.panel,
        (width) => this.sidebarWidth(width), () => this.tui.terminal!.columns, () => this.leave());
      this.tui.setLayoutRoot!(this.wrapper);
      this.tui.requestRender();
    } catch {
      // Best-effort rollback if an unsupported implementation rejects the root.
      try { this.unmount(); } catch { /* Renderer no longer accepts layout/focus writes. */ }
      this.failed = true;
      this.onFailure();
    }
  }

  focus(): boolean {
    this.visible = true;
    this.reconcile();
    if (!this.available || !this.wrapper || this.tui.layoutRoot !== this.wrapper) return false;
    this.captureReturnFocus();
    this.tui.setFocus!(this.panel);
    this.tui.requestRender();
    return true;
  }

  /** Traverse current mounted children, not cached layout boxes (editor slots can change mid-frame). */
  private nativeComponents(): Component[] {
    const root = this.tui.layoutRoot;
    const roots = root ? [root === this.wrapper ? this.nativeRoot : root] : this.tui.children ?? [];
    const live = new Set<Component>();
    const visit = (component: Component | undefined) => {
      if (!component || component === this.panel || live.has(component)) return;
      live.add(component);
      const children = (component as Component & { children?: readonly Component[] }).children;
      if (Array.isArray(children)) for (const child of children) visit(child);
    };
    for (const component of roots) visit(component);
    return [...live];
  }

  /** Called by both the command path and mouse press before fullscreen transfers focus. */
  captureReturnFocus(): void {
    const live = this.nativeComponents();
    const current = this.tui.getFocusedComponent?.();
    if (current && live.includes(current)) this.returnFocus = current;
    else if (this.returnFocus && !live.includes(this.returnFocus)) this.returnFocus = null;
  }

  leave(): void {
    if (this.tui.getFocusedComponent?.() === this.panel) {
      const live = this.nativeComponents();
      // EditorComponent's required methods survive custom editor wrappers and jiti class boundaries.
      // An overlay is not in native children. A replaced editor is absent even if an old frame retains it.
      const fallback = live.findLast((component) => {
        const editor = component as Component & { getText?: unknown; setText?: unknown };
        return typeof editor.handleInput === "function" && typeof editor.getText === "function"
          && typeof editor.setText === "function";
      });
      this.returnFocus = this.returnFocus && live.includes(this.returnFocus) ? this.returnFocus : fallback ?? null;
      this.tui.setFocus?.(this.returnFocus);
      this.tui.requestRender();
    }
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.reconcile();
  }

  private unmount(): void {
    this.leave();
    try {
      // Do not clobber another extension's root or a replacement renderer.
      if (this.wrapper && this.tui.layoutRoot === this.wrapper) {
        this.tui.setLayoutRoot?.(this.nativeRoot);
        this.tui.requestRender();
      }
    } finally {
      this.wrapper = undefined;
      this.nativeRoot = undefined;
    }
  }

  dispose(): void {
    if (this.dead) return;
    this.dead = true;
    try { this.unmount(); } catch { /* Teardown must not interrupt native shutdown. */ }
    this.panel.dispose();
  }
}
