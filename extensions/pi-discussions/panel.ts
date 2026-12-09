import { stripVTControlCharacters } from "node:util";
import { isKeyRepeat, matchesKey, parseColor, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Color, Component, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";

import { displayText, STORE_ERROR_ID, type DiscussionSource, type DiscussionSummary } from "./skill-runtime.ts";
export { displayText, STORE_ERROR_ID };
export type { DiscussionSource, DiscussionSummary, DiscussionMessagePreview } from "./skill-runtime.ts";

export interface PanelTheme {
  fg(color: "accent" | "dim" | "muted" | "border", text: string): string;
  style?(text: string, options: { fg: Color }): string;
  bold(text: string): string;
  bg?(color: "selectedBg", text: string): string;
}
export interface PanelActions {
  open(id: string): void;
  markRead?(id: string): void;
  setStatus?(id: string, status: DiscussionSummary["status"]): void;
  setArchived?(id: string, archived: boolean): void;
  leave(): void;
  hide(): void;
  render(): void;
  resize?(direction: -1 | 1): void;
  /** Called before the renderer applies focus:true, while the native target is still focused. */
  beforeMouseFocus?(): void;
}

const statusText = { open: "открыта", deferred: "отложена", done: "завершена" };
// Status colors are concrete RGB values; Pi only handles terminal color depth.
const statusColor = {
  open: parseColor("#F4C76B"),
  deferred: parseColor("#B0B0B0"),
  done: parseColor("#6FD6A0"),
};
const statusControls = [
  { key: "1", status: "open", label: "Откр." },
  { key: "2", status: "deferred", label: "Отл." },
  { key: "3", status: "done", label: "Зав." },
] as const;

/** Compact only the explicit ticket / priority prefix used in review titles. */
function topicTitle(value: string): { label: string; metadata?: string } {
  const title = displayText(value).trim();
  const match = /^([A-Z][A-Z0-9]*-\d+\s*·\s*P\d+)\s*·\s*(\S.*)$/u.exec(title);
  return match ? { label: match[2], metadata: match[1] } : { label: title };
}

export class DiscussionsPanel implements Component {
  focused = false;
  capturesViewportInput = true;
  private selectedId?: string;
  private offset = 0;
  private rows = new Map<number, string>();
  private archiveButton?: { row: number; start: number; end: number };
  private previewArchiveButton?: { row: number; end: number; archived: boolean };
  private statusButtons: Array<{ row: number; start: number; end: number; status: DiscussionSummary["status"] }> = [];
  private footerButtons: Array<{ row: number; start: number; end: number; run: () => void }> = [];
  private capacity = 1;
  private preview?: { id: string; offset: number; pageSize: number; maxOffset: number };
  private wrappedMessages?: { width: number; messages: readonly DiscussionMessagePreview[]; lines: string[] };
  private disposed = false;

  constructor(
    private source: DiscussionSource,
    private theme: PanelTheme,
    private height: () => number,
    private actions: PanelActions,
    private archivedView = false,
  ) {}

  setArchivedView(archived: boolean): void {
    if (this.archivedView === archived) return;
    this.archivedView = archived;
    this.selectedId = undefined;
    this.offset = 0;
    this.rows.clear();
    this.archiveButton = undefined;
    this.closePreview();
  }

  private items(all = this.source.list()): readonly DiscussionSummary[] {
    return all.filter((item) => item.id === STORE_ERROR_ID || !!item.archived === this.archivedView);
  }

  get selection(): string | undefined {
    const items = this.items();
    return items.find((item) => item.id === this.selectedId)?.id ?? items[0]?.id;
  }

  select(id: string): boolean {
    if (!this.items().some((item) => item.id === id)) return false;
    this.selectedId = id;
    this.actions.render();
    return true;
  }

  private move(delta: number): void {
    const items = this.items();
    const index = Math.max(0, items.findIndex((item) => item.id === this.selection));
    this.selectedId = items[Math.max(0, Math.min(items.length - 1, index + delta))]?.id;
    this.actions.render();
  }

  private closePreview(): void {
    this.preview = undefined;
    this.previewArchiveButton = undefined;
    this.statusButtons = [];
    this.footerButtons = [];
    this.wrappedMessages = undefined;
    this.actions.render();
  }

  private scrollPreview(delta: number): void {
    if (!this.preview) return;
    this.preview.offset = Math.max(0, Math.min(this.preview.maxOffset, this.preview.offset + delta));
    this.actions.render();
  }

  private colorStatus(status: DiscussionSummary["status"], text: string): string {
    return this.theme.style?.(text, { fg: statusColor[status] }) ?? text;
  }

  private previewTopic(all = this.source.list()): DiscussionSummary | undefined {
    const id = this.preview?.id;
    return id ? all.find((item) => item.id === id) : undefined;
  }

  private setPreviewStatus(status: DiscussionSummary["status"]): void {
    const topic = this.previewTopic();
    if (topic) this.actions.setStatus?.(topic.id, status);
  }

  private setPreviewArchived(archived?: boolean): void {
    const topic = this.previewTopic();
    if (topic) this.actions.setArchived?.(topic.id, archived ?? !topic.archived);
  }

  private showMessages(): void {
    const id = this.selection;
    if (!id || id === STORE_ERROR_ID) return;
    this.preview = { id, offset: 0, pageSize: 1, maxOffset: 0 };
    this.footerButtons = [];
    this.actions.markRead?.(id);
    this.actions.render();
  }

  private openTopic(id: string | undefined): void {
    if (!id || id === STORE_ERROR_ID) return;
    if (this.preview) this.closePreview();
    this.actions.open(id);
  }

  handleInput(data: string): void {
    if (this.disposed) return;
    if (matchesKey(data, "a")) {
      if (!isKeyRepeat(data)) this.setArchivedView(!this.archivedView);
      return;
    }
    // The divider moves left to widen the right column, and right to narrow it.
    if (matchesKey(data, "shift+left")) { this.actions.resize?.(1); return; }
    if (matchesKey(data, "shift+right")) { this.actions.resize?.(-1); return; }
    const preview = this.preview;
    if (preview) {
      if (this.actions.setArchived && matchesKey(data, "4")) {
        if (!isKeyRepeat(data)) this.setPreviewArchived();
        return;
      }
      const control = this.actions.setStatus && statusControls.find(({ key }) => matchesKey(data, key));
      if (control) {
        if (!isKeyRepeat(data)) this.setPreviewStatus(control.status);
        return;
      }
      if (matchesKey(data, "left") || matchesKey(data, "escape")) this.closePreview();
      else if (matchesKey(data, "tab")) { this.closePreview(); this.actions.leave(); }
      else if (matchesKey(data, "h")) { this.closePreview(); this.actions.hide(); }
      else if (matchesKey(data, "up") || matchesKey(data, "k")) this.scrollPreview(-1);
      else if (matchesKey(data, "down") || matchesKey(data, "j")) this.scrollPreview(1);
      else if (matchesKey(data, "pageUp")) this.scrollPreview(-preview.pageSize);
      else if (matchesKey(data, "pageDown")) this.scrollPreview(preview.pageSize);
      else if (matchesKey(data, "home")) this.scrollPreview(-preview.offset);
      else if (matchesKey(data, "end")) this.scrollPreview(preview.maxOffset);
      else if (matchesKey(data, "return")) this.openTopic(this.previewTopic()?.id);
      return;
    }
    if (matchesKey(data, "right")) {
      this.showMessages();
      return;
    }
    if (matchesKey(data, "escape") || matchesKey(data, "tab")) this.actions.leave();
    else if (matchesKey(data, "h")) this.actions.hide();
    else if (matchesKey(data, "up") || matchesKey(data, "k")) this.move(-1);
    else if (matchesKey(data, "down") || matchesKey(data, "j")) this.move(1);
    else if (matchesKey(data, "pageUp")) this.move(-this.capacity);
    else if (matchesKey(data, "pageDown")) this.move(this.capacity);
    else if (matchesKey(data, "home")) this.move(-this.items().length);
    else if (matchesKey(data, "end")) this.move(this.items().length);
    else if (matchesKey(data, "return")) this.openTopic(this.selection);
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.disposed) return;
    if (event.type === "wheel") {
      if (this.preview) this.scrollPreview(event.wheelDelta ?? 0);
      else this.move(Math.sign(event.wheelDelta ?? 0));
      return { handled: true, render: true };
    }
    if (event.button !== "left") return;
    // Fullscreen synthesizes click only after a handled press; otherwise transcript selection wins.
    if (event.type === "press") {
      this.actions.beforeMouseFocus?.();
      return { handled: true, focus: true };
    }
    if (event.type === "click") {
      const footer = this.footerButtons.find(({ row, start, end }) => event.y === row && event.x >= start && event.x < end);
      if (footer) {
        footer.run();
        return { handled: true, render: true };
      }
      if (this.preview) {
        const archive = this.previewArchiveButton;
        if (archive && event.y === archive.row && event.x >= 1 && event.x < archive.end) {
          this.setPreviewArchived(archive.archived);
          return { handled: true };
        }
        const control = this.statusButtons.find(({ row, start, end }) => event.y === row && event.x >= start && event.x < end);
        if (control) this.setPreviewStatus(control.status);
        return { handled: true };
      }
      const button = this.archiveButton;
      const id = this.rows.get(event.y);
      if (button && event.y === button.row && event.x >= button.start && event.x < button.end) {
        this.setArchivedView(!this.archivedView);
      }
      else if (id) this.select(id);
      return { handled: true, render: true };
    }
    return { handled: true };
  }

  private wrapMessages(messages: readonly DiscussionMessagePreview[], width: number): string[] {
    const cached = this.wrappedMessages;
    if (cached?.width === width && cached.messages.length === messages.length
      && cached.messages.every((message, i) => message.body === messages[i].body && message.unread === messages[i].unread)) return cached.lines;
    const lines: string[] = [];
    for (const [i, message] of messages.entries()) {
      if (i) lines.push("");
      const paragraphs = stripVTControlCharacters(message.body).split(/\r\n|\n|\r/);
      const prefix = `${message.unread ? "● " : ""}${i + 1}. `;
      for (const [j, paragraph] of paragraphs.entries()) {
        lines.push(...wrapTextWithAnsi(`${j === 0 ? prefix : ""}${displayText(paragraph)}`, width));
      }
    }
    this.wrappedMessages = { width, messages, lines };
    return lines;
  }

  render(width: number): string[] {
    if (this.disposed || width <= 0) return [];
    const height = Math.max(1, Math.floor(this.height()));
    const inner = Math.max(0, width - 2);
    const all = this.source.list();
    this.rows.clear();
    this.archiveButton = undefined;
    this.previewArchiveButton = undefined;
    this.statusButtons = [];
    this.footerButtons = [];
    const lines: string[] = [];
    const renderLine = (text: string, color?: "accent" | "dim", selected = false) => {
      let content = truncateToWidth(text, inner, "…", true);
      if (color) content = this.theme.fg(color, content);
      if (selected) content = this.theme.bg?.("selectedBg", content) ?? content;
      return this.theme.fg("border", "│") + content + this.theme.fg("border", "│");
    };
    const add = (text: string, color?: "accent" | "dim", selected = false) => {
      const row = lines.length;
      lines.push(renderLine(text, color, selected));
      return row;
    };
    const addFooter = (actions: Array<{ label: string; short?: string; optional?: boolean; run: () => void }>) => {
      if (lines.length >= height) return;
      const labels = actions.map(({ label }) => label);
      const separator = " · ";
      const requiredLabels = labels.filter((_label, i) => !actions[i].optional);
      if (visibleWidth(requiredLabels.join(separator)) > inner) actions.forEach(({ short }, i) => { if (short) labels[i] = short; });
      const parts: string[] = [];
      let start = 1;
      const row = lines.length;
      for (const [i, { run }] of actions.entries()) {
        const end = start + visibleWidth(labels[i]);
        if (end > inner + 1) break;
        this.footerButtons.push({ row, start, end, run });
        parts.push(this.theme.fg("accent", labels[i]));
        start = end + visibleWidth(separator);
      }
      if (parts.length) add(parts.join(this.theme.fg("dim", separator)));
    };
    const preview = this.preview, topic = this.previewTopic(all);
    if (preview && topic) {
      const messages = this.source.messages?.(preview.id) ?? [];
      const body = messages.length ? this.wrapMessages(messages, Math.max(1, inner)) : ["Сообщений пока нет"];
      const unread = messages.filter((message) => message.unread).length;
      const title = displayText(topic.title);
      const titleLines = height >= 8 && inner ? wrapTextWithAnsi(title, inner) : [title];
      for (const [i, line] of titleLines.slice(0, 2).entries()) {
        const text = i === 1 && titleLines.length > 2 ? truncateToWidth(line + " …", inner, "…") : line;
        add(this.theme.bold(text), "accent");
      }
      const infoRow = add("");
      if (this.actions.setStatus && height >= 4) {
        let start = 1; // left border
        const compact = inner < 26;
        const buttons = statusControls.map(({ key, status, label }) => {
          const active = topic.status === status;
          const caption = `${key} ${compact ? label.slice(0, 2) : label}`;
          const text = active ? `[${caption}]` : compact ? caption : ` ${caption} `;
          const end = start + visibleWidth(text);
          const bounds = { row: lines.length, start, end, status };
          start = end + 1;
          return { bounds, text: active ? this.colorStatus(status, text) : this.theme.fg("dim", text) };
        });
        if (start - 2 <= inner) {
          add(buttons.map(({ text }) => text).join(" "));
          this.statusButtons = buttons.map(({ bounds }) => bounds);
        } else add(statusText[topic.status], "dim");
      }
      if (this.actions.setArchived && height > lines.length + 1) {
        const label = topic.archived ? "[4 Вернуть из архива]" : "[4 В архив]";
        const row = add(label, "accent");
        this.previewArchiveButton = { row, end: Math.min(inner, visibleWidth(label)) + 1, archived: !topic.archived };
      }
      preview.pageSize = Math.max(1, height - lines.length - 1);
      preview.maxOffset = Math.max(0, body.length - preview.pageSize);
      preview.offset = Math.min(preview.offset, preview.maxOffset);
      const end = Math.min(preview.offset + preview.pageSize, body.length);
      const range = preview.maxOffset ? ` · ↕ ${preview.offset + 1}–${end}/${body.length}` : "";
      const unreadLabel = unread ? ` · ● ${unread}` : "";
      const info = `Сообщения: ${messages.length}${unreadLabel}${range}`;
      lines[infoRow] = renderLine(visibleWidth(info) <= inner ? info : `${messages.length} сообщ.${unreadLabel}${range}`, "dim");
      for (const line of body.slice(preview.offset, end)) add(line);
      addFooter([
        { label: "← Назад", short: "←", run: () => this.closePreview() },
        { label: "Enter Открыть", short: "Enter", run: () => this.openTopic(this.previewTopic()?.id) },
      ]);
      return lines.slice(0, height).map((line) => truncateToWidth(line, width, "", true));
    }
    this.preview = undefined;
    this.wrappedMessages = undefined;
    const items = this.items(all);
    const selected = items.find((item) => item.id === this.selectedId) ?? items[0];
    this.selectedId = selected?.id;
    const index = Math.max(0, items.findIndex((item) => item.id === this.selectedId));
    const details: string[] = [];
    if (selected && height >= 5) {
      const { metadata } = topicTitle(selected.title);
      const read = selected.unread ? "не прочитана" : "прочитана";
      const state = statusText[selected.status];
      const text = metadata ? `${metadata} · ${state} · ${read}` : `${state} · ${read}`;
      details.push(metadata && visibleWidth(text) > inner ? `${metadata} · ${state}` : text);
      if (height >= 14) {
        if (selected.sourceState) details.push(displayText(selected.sourceState));
        if (selected.summary) details.push(...wrapTextWithAnsi(displayText(selected.summary), Math.max(1, inner)).slice(0, 2));
      }
    }
    this.capacity = Math.max(1, height - 2 - details.length); // heading and actions
    this.offset = Math.max(0, Math.min(this.offset, Math.max(0, items.length - this.capacity)));
    if (index < this.offset) this.offset = index;
    if (index >= this.offset + this.capacity) this.offset = index - this.capacity + 1;
    const heading = `${this.archivedView ? "Архив" : "Темы"} · ${items.length}`;
    const archiveUnread = !this.archivedView && all.some((item) => item.id !== STORE_ERROR_ID && item.archived && item.unread);
    const button = this.archivedView ? "[Темы · a]" : archiveUnread ? "[● Архив · a]" : "[Архив · a]";
    const start = visibleWidth(heading) + 2;
    const buttonEnd = start + visibleWidth(button);
    const styledHeading = this.theme.fg(this.focused ? "accent" : "dim", this.theme.bold(heading));
    if (buttonEnd <= inner) {
      const row = add(`${styledHeading}  ${this.theme.fg("accent", button)}`);
      this.archiveButton = { row, start: start + 1, end: buttonEnd + 1 }; // left border
    } else add(styledHeading);
    for (const item of items.slice(this.offset, this.offset + this.capacity)) {
      const isSelected = item.id === selected?.id;
      const marker = isSelected ? this.theme.fg("accent", "›") : " ";
      const dot = item.unread ? "●" : " ";
      const label = stripVTControlCharacters(truncateToWidth(`${dot} ${topicTitle(item.title).label}`, Math.max(0, inner - 2), "…", true));
      const row = add(`${marker} ${this.colorStatus(item.status, label)}`, undefined, isSelected);
      this.rows.set(row, item.id);
    }
    if (!items.length) add(this.archivedView ? "Архив пуст" : "Тем пока нет", "dim");
    for (const detail of details) add(detail, "dim");
    const canOpen = selected && selected.id !== STORE_ERROR_ID;
    addFooter([
      ...(canOpen ? [
        { label: "→ Сообщения", short: "→", run: () => this.showMessages() },
        { label: "Enter Открыть", short: "Enter", run: () => this.openTopic(this.selection) },
      ] : []),
      { label: inner >= 39 ? "h Свернуть" : "[h]", optional: true, run: () => this.actions.hide() },
    ]);
    return lines.slice(0, height).map((line) => truncateToWidth(line, width, "", true));
  }

  invalidate(): void {}
  dispose(): void { this.disposed = true; this.rows.clear(); this.wrappedMessages = undefined; }
}
