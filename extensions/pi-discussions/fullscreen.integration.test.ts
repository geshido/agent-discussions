import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import {
  tui, jiti, agentDist, FakeTerminal, DiscussionsPanel, FullscreenDiscussionsAdapter,
  MIN_COLUMNS, PANEL_WIDTH, topics, theme, settle,
} from "./test-support.ts";

const { createChatViewport } = await jiti.import(join(agentDist, "modes/interactive/chat-viewport.js"));
const { createInteractiveTuiReference } = await jiti.import(join(agentDist, "modes/interactive/tui-renderer.js"));
const { UserMessageComponent } = await jiti.import(join(agentDist, "modes/interactive/components/user-message.js"));
const { initTheme, getEditorTheme } = await jiti.import(join(agentDist, "modes/interactive/theme/theme.js"));
const { InteractiveMode } = await jiti.import(join(agentDist, "modes/interactive/interactive-mode.js"));
initTheme("dark", false);

function fixture(t: any, showSidebar = true) {
  const terminal = new FakeTerminal();
  let renderer = new tui.TuiAltScreen(terminal, false, undefined, { copyOnSelect: false });
  const proxy = createInteractiveTuiReference(() => renderer);
  const document = new tui.Container();
  document.addChild(new UserMessageComponent(Array.from({ length: 100 }, (_, i) => `Native transcript ${i}: ${"сообщение ".repeat(12)}`).join("\n\n")));
  const editor = new tui.Editor(proxy, getEditorTheme());
  const editorContainer = new tui.Container();
  editorContainer.addChild(editor);
  // Minimal host context for the real editor replacement and ui.custom implementations.
  const host = {
    editor, defaultEditor: editor, editorContainer, ui: proxy, extensionDialogs: [],
    extensionOverlays: new Map(), keybindings: {}, disposeActiveSelector() {},
  };
  const replaceEditor = () => {
    const replacement = new tui.Editor(proxy, getEditorTheme());
    InteractiveMode.prototype.setCustomEditorComponent.call(host, () => replacement);
    return replacement;
  };
  const custom = (factory: Function) => InteractiveMode.prototype.showExtensionCustom.call(host, factory, {
    overlay: true, overlayOptions: { width: "90%", maxHeight: "90%", anchor: "center" },
  });
  const widgetsAbove = new tui.Container();
  const pendingMessages = new tui.Container();
  const status = new tui.Container();
  const widgetsBelow = new tui.Container();
  const footer = new tui.Container();
  footer.addChild(new tui.Text("Native footer", 0, 0));
  const viewport = createChatViewport({ document, editor: editorContainer, widgetsAbove, widgetsBelow, footer, pendingMessages, status });
  const components = [document, pendingMessages, status, widgetsAbove, editorContainer, widgetsBelow, footer];
  for (const component of components) renderer.addChild(component);
  renderer.setLayoutRoot(viewport.root);
  renderer.setFocus(editor);
  const opened: string[] = [];
  const items = topics();
  let adapter: any;
  const panel = new DiscussionsPanel({
    list: () => items,
    messages: (id: string) => id === "topic-0" ? [
      { body: "Synthetic read reply", unread: false }, { body: "Synthetic unread reply", unread: true },
    ] : [],
  }, theme, () => terminal.rows, {
    open: (id: string) => opened.push(id), leave: () => adapter.leave(),
    setStatus: (id: string, status: (typeof items)[number]["status"]) => {
      items.find((item) => item.id === id)!.status = status;
      proxy.requestRender();
    },
    setArchived: (id: string, archived: boolean) => {
      Object.assign(items.find((item) => item.id === id)!, { archived });
      proxy.requestRender();
    },
    beforeMouseFocus: () => adapter.captureReturnFocus(),
    hide: () => adapter.setVisible(false), render: () => proxy.requestRender(),
    resize: (direction: -1 | 1) => adapter.resize(direction),
  });
  adapter = new FullscreenDiscussionsAdapter(proxy, panel);
  const observer = adapter.observer();
  widgetsAbove.addChild(observer);
  renderer.start();
  if (showSidebar) adapter.setVisible(true);
  const frame = async () => {
    renderer.renderNow(true);
    await settle();
    renderer.renderNow(true);
    await settle();
    return renderer.mode === "fullscreen" ? renderer.getScreenLines() : [];
  };
  const click = (x: number, y: number) => {
    terminal.input(`\x1b[<0;${x + 1};${y + 1}M`);
    terminal.input(`\x1b[<0;${x + 1};${y + 1}m`);
  };
  // Same sequence as InteractiveMode.switchTuiMode; use the real stable Proxy and both renderers.
  const switchMode = (mode: "regular" | "fullscreen") => {
    const previous = renderer;
    const children = [...previous.children];
    const focus = previous.getFocusedComponent();
    previous.stop({ preserveScreen: true });
    previous.setFocus(null);
    previous.clear();
    if (previous.mode === "fullscreen") previous.setLayoutRoot(undefined);
    renderer = mode === "fullscreen"
      ? new tui.TuiAltScreen(terminal, false, undefined, { copyOnSelect: false })
      : new tui.TuiMainScreen(terminal, false);
    for (const child of children) renderer.addChild(child);
    if (mode === "fullscreen") renderer.setLayoutRoot(viewport.root);
    renderer.invalidate();
    renderer.setFocus(focus);
    renderer.start();
    return previous;
  };
  t.after(() => { adapter.dispose(); renderer.stop(); });
  return { terminal, proxy, renderer: () => renderer, viewport, document, editor, editorContainer, footer, widgetsAbove, panel, adapter, observer, opened, items, frame, click, switchMode, replaceEditor, custom };
}

function findBox(box: any, component: any): any {
  if (box.component === component) return box;
  for (const child of box.children) { const found = findBox(child, component); if (found) return found; }
}

test("fullscreen starts with native full width and reserves space only after opening the panel", async (t) => {
  const f = fixture(t, false);
  const initial = await f.frame();
  assert.equal(f.renderer().layoutRoot, f.viewport.root);
  assert.equal(findBox(f.renderer().currentLayout.root, f.viewport.root).rect.width, f.terminal.columns);
  assert.doesNotMatch(initial.join("\n"), /Темы ·/);
  f.adapter.setVisible(true);
  const screen = await f.frame();
  const renderer = f.renderer();
  assert.ok(renderer.layoutRoot instanceof tui.HStack);
  assert.equal(renderer.layoutRoot.children[0], f.viewport.root, "native root is not replaced or reconstructed");
  const layout = renderer.currentLayout;
  assert.equal(findBox(layout.root, f.viewport.root).rect.width, f.terminal.columns - PANEL_WIDTH);
  assert.equal(findBox(layout.root, f.panel).rect.width, PANEL_WIDTH);
  assert.equal(layout.primaryScrollView, f.viewport.transcript, "native scrollback owns primary scroll");
  assert.equal(findBox(layout.root, f.editorContainer).rect.width, f.terminal.columns - PANEL_WIDTH);
  assert.equal(f.editor.lastWidth, f.terminal.columns - PANEL_WIDTH - 1, "native editor reserves its own cursor column");
  assert.equal(findBox(layout.root, f.footer).rect.width, f.terminal.columns - PANEL_WIDTH);
  assert.match(screen.join("\n"), /Native transcript 99/);
  assert.match(screen.join("\n"), /Native footer/);
  assert.match(screen.join("\n"), /Темы · 30/);
  assert.ok(screen.every((line: string) => tui.visibleWidth(line) <= f.terminal.columns));
  assert.equal(renderer.getFocusedComponent(), f.editor, "mount does not steal editor focus");
  assert.ok(f.terminal.output.some((write) => write.includes("\x1b[?1049h")), "actual alternate-screen terminal output");
});

test("sidebar refresh at the same width preserves cached native render output", async (t) => {
  const f = fixture(t);
  const native = new tui.Text("Native footer before", 0, 0);
  f.footer.clear();
  f.footer.addChild(native);
  const first = await f.frame();
  assert.match(first.join("\n"), /Native footer before/);
  const width = findBox(f.renderer().currentLayout.root, f.footer).rect.width;
  const nativeLines = f.footer.render(width);
  const nativeSnapshot = [...nativeLines];
  Object.freeze(nativeLines);

  f.items[0].title = "Updated topic at the same width";
  f.renderer().renderNow(); // Flush an incremental frame without resetting the caches.
  const updated = f.renderer().getScreenLines().join("\n");
  assert.match(updated, /Updated topic at the same width/);
  assert.match(updated, /Native footer before/);
  assert.deepEqual(f.footer.render(width), nativeSnapshot);

  native.setText("Native footer after");
  f.renderer().renderNow();
  const changed = f.renderer().getScreenLines().join("\n");
  assert.match(changed, /Native footer after/);
  assert.doesNotMatch(changed, /Native footer before/);
  assert.deepEqual(nativeLines, nativeSnapshot);
});

test("sidebar header and a toggle between topics and archive without opening a session", async (t) => {
  const f = fixture(t);
  const snapshots = structuredClone(f.items);
  Object.assign(f.items[1], { archived: true, title: "Archived example" });
  const screen = (await f.frame()).join("\n");
  assert.match(screen, /Темы · 29.*\[Архив · a\]/);
  assert.doesNotMatch(screen, /Archived example/);
  f.items[1].unread = true;
  assert.match((await f.frame()).join("\n"), /Темы · 29.*\[● Архив · a\]/);
  const panelBox = findBox(f.renderer().currentLayout.root, f.panel);
  const buttonX = panelBox.rect.x + tui.visibleWidth("│Темы · 29  [");
  f.click(buttonX, panelBox.rect.y);
  const archive = (await f.frame()).join("\n");
  assert.match(archive, /Архив · 1.*\[Темы · a\]/);
  assert.match(archive, /Archived example/);
  assert.equal(f.panel.selection, "topic-1");
  assert.equal(f.renderer().getFocusedComponent(), f.panel);
  f.terminal.input("a");
  assert.match((await f.frame()).join("\n"), /Темы · 29.*\[● Архив · a\]/);
  f.items[1].unread = false;
  assert.match((await f.frame()).join("\n"), /Темы · 29.*\[Архив · a\]/);
  assert.equal(f.panel.selection, "topic-0");
  assert.deepEqual(f.opened, []);
  Object.assign(snapshots[1], { archived: true, title: "Archived example" });
  assert.deepEqual(f.items, snapshots);
});

test("Shift+arrows resize the whole sidebar in the list and preview", async (t) => {
  const f = fixture(t);
  await f.frame();
  assert.ok(f.adapter.focus());
  const wrapper = f.renderer().layoutRoot;
  const assertWidth = async (expected: number) => {
    const screen = await f.frame();
    const root = f.renderer().currentLayout.root;
    assert.equal(findBox(root, f.panel).rect.width, expected);
    assert.equal(findBox(root, f.viewport.root).rect.width, f.terminal.columns - expected);
    assert.equal(f.renderer().layoutRoot, wrapper);
    assert.equal(f.renderer().getFocusedComponent(), f.panel);
    assert.ok(screen.every((line: string) => tui.visibleWidth(line) <= f.terminal.columns));
    return screen.join("\n");
  };
  f.terminal.input("\x1b[1;2D"); // Shift+Left
  assert.match(await assertWidth(PANEL_WIDTH + 4), /Темы · 30/);
  f.terminal.input("\x1b[C"); // Right opens preview
  f.terminal.input("\x1b[1;2C"); // Shift+Right keeps preview open
  assert.match(await assertWidth(PANEL_WIDTH), /Synthetic unread reply/);
  for (let i = 0; i < 8; i++) f.terminal.input("\x1b[1;2C");
  await assertWidth(30);
  f.terminal.input("\x1b[D");
  for (let i = 0; i < 20; i++) f.terminal.input("\x1b[1;2D");
  await assertWidth(f.terminal.columns - 72);
  f.terminal.resize(MIN_COLUMNS);
  await assertWidth(PANEL_WIDTH);
  f.terminal.resize(140);
  await assertWidth(f.terminal.columns - 72);
  f.click(75, 2); // In the resized sidebar, left of the original divider.
  assert.equal(f.panel.selection, "topic-1");
  f.click(4, 4);
  assert.equal(f.renderer().getFocusedComponent(), f.editor);
  assert.deepEqual(f.opened, []);
});

test("real SGR mouse selects once without opening, keyboard opens, wheel is isolated and native editor regains focus", async (t) => {
  const f = fixture(t);
  await f.frame();
  const x = f.terminal.columns - PANEL_WIDTH + 3;
  const nativeScroll = f.viewport.transcript.scrollTop;
  f.click(x, 2); // second list entry (local row 2)
  await f.frame();
  assert.equal(f.panel.selection, "topic-1");
  assert.deepEqual(f.opened, []);
  assert.equal(f.renderer().getFocusedComponent(), f.panel);
  assert.equal(f.renderer().hasActiveSelection(), false);
  f.terminal.input("\x1b[B");
  assert.equal(f.panel.selection, "topic-2");
  f.terminal.input("\r");
  assert.deepEqual(f.opened, ["topic-2"]);
  f.terminal.input(`\x1b[<65;${x + 1};5M`);
  assert.equal(f.panel.selection, "topic-3");
  assert.equal(f.viewport.transcript.scrollTop, nativeScroll, "panel wheel does not scroll native transcript");
  await f.frame();
  const actionRow = f.panel.render(PANEL_WIDTH).findIndex((line: string) => line.includes("Enter Открыть"));
  f.click(f.terminal.columns - PANEL_WIDTH + tui.visibleWidth("│→ Сообщения · "), actionRow);
  assert.deepEqual(f.opened, ["topic-2", "topic-3"]);
  f.terminal.input("\x1b[6~"); // pageDown must reach focused panel, not primary transcript
  assert.notEqual(f.panel.selection, "topic-3");
  assert.equal(f.viewport.transcript.scrollTop, nativeScroll);
  f.terminal.input("\x1b");
  assert.equal(f.renderer().getFocusedComponent(), f.editor);
  f.terminal.input("x");
  assert.equal(f.editor.getText(), "x");
  f.terminal.input("\x1b[5~");
  assert.ok(f.viewport.transcript.scrollTop < nativeScroll, "native PageUp survives wrapping");
  await f.frame();
  assert.ok(f.adapter.focus());
  const editorRect = findBox(f.renderer().currentLayout.root, f.editorContainer).rect;
  f.click(editorRect.x + 3, editorRect.y + 1);
  assert.equal(f.renderer().getFocusedComponent(), f.editor, "native editor mouse routing survives");
  f.terminal.input("y");
  assert.match(f.editor.getText(), /y/);
});

test("Right and Left open and close the message preview through the fullscreen renderer", async (t) => {
  const f = fixture(t);
  await f.frame();
  assert.ok(f.adapter.focus());
  f.terminal.input("\x1b[C");
  const preview = (await f.frame()).join("\n");
  assert.match(preview, /Synthetic unread reply/);
  assert.match(preview, /Synthetic read reply/);
  assert.match(preview, /Сообщения: 2 · ● 1/);
  assert.match(preview, /\[1 Откр\.\]/);
  const { x, y } = findBox(f.renderer().currentLayout.root, f.panel).rect;
  const rowOf = (label: string) => f.panel.render(PANEL_WIDTH).findIndex((line: string) => line.includes(label));
  const statusRow = rowOf("[1 Откр.]");
  assert.equal(statusRow, 3, "long title wraps before the controls");
  f.click(x + tui.visibleWidth("│[1 Откр.]   2"), y + statusRow);
  const updated = (await f.frame()).join("\n");
  assert.match(updated, /\[2 Отл\.\]/);
  assert.match(updated, /Synthetic read reply/);
  assert.equal(f.items[0].status, "deferred");
  assert.equal(f.items[0].unread, true, "status change does not mark incoming read");
  f.click(x + 2, y + rowOf("[4 В архив]"));
  const archived = (await f.frame()).join("\n");
  assert.equal(f.items[0].archived, true);
  assert.match(archived, /\[4 Вернуть из архива\]/);
  assert.match(archived, /Synthetic read reply/);
  f.click(x + 2, y + rowOf("[4 Вернуть из архива]"));
  assert.match((await f.frame()).join("\n"), /\[4 В архив\]/);
  assert.equal(f.items[0].archived, false);
  assert.equal(f.items[0].status, "deferred");
  assert.equal(f.items[0].unread, true);
  assert.deepEqual(f.opened, []);
  f.terminal.input("\x1b[D");
  assert.match((await f.frame()).join("\n"), /Темы · 30/);
  assert.equal(f.panel.selection, "topic-0");
  assert.equal(f.items[0].unread, true);
  f.click(x + 2, y + rowOf("→ Сообщения"));
  assert.match((await f.frame()).join("\n"), /Synthetic read reply/);
  f.click(x + 2, y + rowOf("← Назад"));
  assert.match((await f.frame()).join("\n"), /Темы · 30/);
  f.terminal.input("\x1b[C");
  await f.frame();
  f.click(x + tui.visibleWidth("│← Назад · "), y + rowOf("Enter Открыть"));
  assert.deepEqual(f.opened, ["topic-0"]);
});

test("clicking the transcript returns focus to the editor without consuming native mouse input", async (t) => {
  const f = fixture(t);
  await f.frame();
  assert.ok(f.adapter.focus());
  const before = f.viewport.transcript.scrollTop;
  f.terminal.input("\x1b[<64;4;4M");
  await f.frame();
  assert.ok(f.viewport.transcript.scrollTop < before);
  assert.equal(f.renderer().getFocusedComponent(), f.panel, "scrolling alone does not transfer keyboard focus");
  f.renderer().scrollToBottom();
  const screen = await f.frame();
  const row = screen.findIndex((line: string) => line.includes("Native transcript"));
  assert.ok(row >= 0);
  f.click(3, row);
  assert.equal(f.renderer().getFocusedComponent(), f.editor);
  assert.ok(f.adapter.shown, "the panel stays open");
  f.terminal.input("back in chat");
  assert.equal(f.editor.getText(), "back in chat");
  assert.ok(f.adapter.focus());
  f.terminal.input(`\x1b[<0;4;${row + 1}M`);
  f.terminal.input(`\x1b[<32;24;${row + 1}M`);
  f.terminal.input(`\x1b[<0;24;${row + 1}m`);
  assert.equal(f.renderer().hasActiveSelection(), true);
  assert.deepEqual(f.opened, []);
});

test("real resize hides panel immediately, restores full native width and focus, then reattaches without nesting", async (t) => {
  const f = fixture(t);
  await f.frame();
  assert.ok(f.adapter.focus());
  for (const width of [MIN_COLUMNS - 1, 50, 12, MIN_COLUMNS, 160, 90, 140]) {
    f.terminal.resize(width);
    // Before deferred reconcile, the HStack visibility predicate already releases the panel width.
    f.renderer().renderNow(true);
    const firstFrame = f.renderer().getScreenLines();
    assert.ok(firstFrame.every((line: string) => tui.visibleWidth(line) <= width));
    await f.frame();
    const layout = f.renderer().currentLayout;
    assert.equal(findBox(layout.root, f.viewport.root).rect.width, width < MIN_COLUMNS ? width : width - PANEL_WIDTH);
    assert.equal(f.renderer().getFocusedComponent(), f.editor);
  }
  f.terminal.resize(140, 6);
  await f.frame();
  assert.equal(f.renderer().layoutRoot, f.viewport.root);
  f.terminal.resize(140, 32);
  await f.frame();
  assert.equal(f.renderer().layoutRoot.children[0], f.viewport.root);
  f.adapter.setVisible(false);
  await f.frame();
  assert.equal(f.renderer().layoutRoot, f.viewport.root);
  f.terminal.resize(160);
  await f.frame();
  assert.equal(f.renderer().layoutRoot, f.viewport.root, "hidden choice survives resize");
  f.adapter.setVisible(true);
  await f.frame();
  assert.equal(f.renderer().layoutRoot.children[0], f.viewport.root);
});

test("renderer switches through actual stable Proxy; widget disposal/reload/shutdown restore owned root", async (t) => {
  const f = fixture(t);
  await f.frame();
  f.adapter.focus();
  const old = f.switchMode("regular");
  await f.frame();
  assert.equal(old.layoutRoot, undefined, "host clears departing fullscreen root");
  assert.equal(f.renderer().getFocusedComponent(), f.editor, "panel focus cannot leak into regular renderer");
  assert.equal(f.adapter.available, false);
  f.switchMode("fullscreen");
  await f.frame();
  assert.equal(f.renderer().layoutRoot.children[0], f.viewport.root);
  f.adapter.focus();
  f.observer.dispose(); // resetExtensionUI disposes the widget on /reload
  assert.equal(f.renderer().layoutRoot, f.viewport.root);
  assert.equal(f.renderer().getFocusedComponent(), f.editor);
  f.widgetsAbove.clear();
  let replacement: any;
  const panel = new DiscussionsPanel({ list: () => topics(1) }, theme, () => 32, { open() {}, leave: () => replacement.leave(), hide() {}, render() {} });
  replacement = new FullscreenDiscussionsAdapter(f.proxy, panel);
  f.widgetsAbove.addChild(replacement.observer());
  await f.frame();
  assert.equal(f.renderer().layoutRoot, f.viewport.root, "reload starts hidden");
  replacement.setVisible(true);
  await f.frame();
  assert.equal(f.renderer().layoutRoot.children[0], f.viewport.root, "reopening creates exactly one wrapper");
  replacement.dispose();
  replacement.dispose();
  await f.frame();
  assert.equal(f.renderer().layoutRoot, f.viewport.root);
  f.terminal.input("after shutdown");
  assert.equal(f.editor.getText(), "after shutdown");
});

test("mouse focus returns to live replacement editor after native setCustomEditorComponent", async (t) => {
  const f = fixture(t);
  await f.frame(); // mount captured editor A
  const replacement = f.replaceEditor(); // real host method removes A, mounts B and focuses B
  await f.frame();
  assert.deepEqual(f.editorContainer.children, [replacement]);
  assert.equal(f.renderer().getFocusedComponent(), replacement);
  f.click(f.terminal.columns - PANEL_WIDTH + 3, 3); // does not call adapter.focus()
  assert.equal(f.renderer().getFocusedComponent(), f.panel);
  f.terminal.input("\x1b");
  assert.equal(f.renderer().getFocusedComponent(), replacement, "detached A must never receive focus");
  f.terminal.input("live B");
  assert.equal(replacement.getText(), "live B");
  assert.equal(f.editor.getText(), "");
});

test("leave rejects a detached cached editor using current children before the next layout frame", async (t) => {
  const f = fixture(t);
  await f.frame();
  f.adapter.focus(); // caches A
  const replacement = f.replaceEditor(); // current tree contains B, last rendered frame still contains A
  f.renderer().setFocus(f.panel); // host restores sidebar focus without going through the command/mouse path
  f.terminal.input("\x1b");
  assert.equal(f.renderer().getFocusedComponent(), replacement);
  f.terminal.input("fallback B");
  assert.equal(replacement.getText(), "fallback B");
  assert.equal(f.editor.getText(), "");
});

test("native custom overlay cannot become a return target when resize mounts the sidebar", async (t) => {
  const f = fixture(t);
  f.terminal.resize(80);
  await f.frame();
  assert.equal(f.renderer().layoutRoot, f.viewport.root);
  let close!: () => void;
  let temporary: any;
  const interaction = f.custom((_tui: any, _theme: any, _keys: any, done: () => void) => {
    close = done;
    temporary = new DiscussionsPanel({ list: () => f.items }, theme, () => 24, {
      open() {}, leave: done, hide: done, render: () => f.proxy.requestRender(),
    });
    return temporary;
  });
  await f.frame();
  assert.equal(f.renderer().getFocusedComponent(), temporary);
  f.terminal.resize(140);
  await f.frame(); // mounts sidebar while ui.custom overlay still has focus
  assert.equal(f.renderer().layoutRoot.children[0], f.viewport.root);
  assert.equal(f.renderer().getFocusedComponent(), temporary);
  assert.notEqual(f.adapter.returnFocus, temporary, "overlay is outside the native root even while mounted");
  close();
  await interaction; // real ui.custom done() hides overlay and disposes its panel
  assert.deepEqual(temporary.render(70), []);
  assert.equal(f.renderer().getFocusedComponent(), f.editor);
  await f.frame();
  f.click(f.terminal.columns - PANEL_WIDTH + 3, 3);
  f.terminal.input("\x1b");
  assert.equal(f.renderer().getFocusedComponent(), f.editor, "disposed overlay must never receive focus");
  f.terminal.input("native editor");
  assert.equal(f.editor.getText(), "native editor");
});

test("Kitty CSI-u letter presses and repeat events navigate and hide through real renderer input", async (t) => {
  const f = fixture(t);
  f.terminal.kittyProtocolActive = true;
  await f.frame();
  f.adapter.focus();
  f.terminal.input("\x1b[106;1:2u"); // j repeat
  assert.equal(f.panel.selection, "topic-1");
  f.terminal.input("\x1b[107;1u"); // k press
  assert.equal(f.panel.selection, "topic-0");
  f.terminal.input("\x1b[104;1u"); // h press
  await f.frame();
  assert.equal(f.renderer().layoutRoot, f.viewport.root);
  assert.equal(f.renderer().getFocusedComponent(), f.editor);
});

test("cleanup does not overwrite a foreign layout; pending reconcile cannot resurrect a disposed adapter", async (t) => {
  const f = fixture(t);
  await f.frame();
  const foreign = new tui.Text("foreign root", 0, 0);
  f.renderer().setLayoutRoot(foreign);
  f.adapter.observe();
  f.adapter.dispose();
  await settle();
  assert.equal(f.renderer().layoutRoot, foreign);
});
