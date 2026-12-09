import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { registerDiscussions, extension, FakeTerminal, tui, theme, topics, settle, jiti, agentDist } from "./test-support.ts";

function harness(mode = "tui", items = topics(3)) {
  const handlers = new Map<string, Function>();
  const commands = new Map<string, any>();
  const terminal = new FakeTerminal();
  const renderer = new tui.TuiAltScreen(terminal, false);
  const native = new tui.Text("native", 0, 0);
  renderer.setLayoutRoot(native);
  let widget: any;
  let temporaryPanel: any;
  let finish: (() => void) | undefined;
  let customCalls = 0, subscriptions = 0;
  let changed: (() => void) | undefined;
  const notifications: string[] = [];
  const statuses: (string | undefined)[] = [];
  const opened: string[] = [];
  const markedRead: string[] = [];
  const pi = {
    on: (name: string, handler: Function) => handlers.set(name, handler),
    registerCommand: (name: string, command: unknown) => commands.set(name, command),
  };
  const ctx = {
    mode, hasUI: mode === "tui" || mode === "rpc",
    ui: {
      notify: (text: string) => notifications.push(text),
      setStatus: (key: string, text: string | undefined) => {
        assert.equal(key, "pi-discussions");
        statuses.push(text);
      },
      setWidget: (_key: string, factory: Function) => { widget?.dispose(); widget = factory(renderer, theme); },
      custom: (factory: Function, options: any) => {
        assert.equal(options.overlay, true);
        customCalls++;
        return new Promise<void>((resolve) => {
          finish = resolve;
          temporaryPanel = factory(renderer, theme, {}, resolve);
        }).finally(() => temporaryPanel.dispose());
      },
    },
  };
  registerDiscussions(pi, {
    source: { list: () => items, subscribe: (callback: () => void) => {
      changed = callback; subscriptions++;
      return () => { changed = undefined; subscriptions--; };
    } },
    open: async (id: string) => { opened.push(id); },
    markRead: (id: string) => {
      markedRead.push(id);
      const item = items.find((item) => item.id === id)!;
      item.unread = false;
      changed?.();
    },
    setStatus: (id: string, status: (typeof items)[number]["status"]) => {
      items.find((item) => item.id === id)!.status = status;
      changed?.();
    },
    setArchived: (id: string, archived: boolean) => {
      Object.assign(items.find((item) => item.id === id)!, { archived });
      changed?.();
    },
  });
  return {
    handlers, commands, terminal, renderer, native, notifications, statuses, opened, markedRead, ctx, pi,
    start: () => handlers.get("session_start")!({}, ctx),
    stop: () => handlers.get("session_shutdown")!({}, ctx),
    run: (name: string, args = "") => commands.get(name).handler(args, ctx),
    widget: () => widget, panel: () => temporaryPanel, finish: () => finish?.(),
    customCalls: () => customCalls, subscriptions: () => subscriptions, changed: () => changed?.(),
  };
}

test("commands focus/toggle, explicit discuss delegates by ID, shutdown/reload clean resources", async () => {
  const h = harness();
  await h.start();
  await settle();
  assert.equal(h.subscriptions(), 1);
  assert.equal(h.renderer.layoutRoot, h.native, "saved topics do not open the panel at startup");
  assert.deepEqual(h.statuses, ["Темы: 3 · 1 откр. · 1 отл. · 1 зав. · 2 непроч."]);
  await h.run("discussions");
  assert.ok(h.renderer.layoutRoot instanceof tui.HStack);
  const panel = h.renderer.layoutRoot.children[1];
  assert.equal(h.renderer.getFocusedComponent(), panel);
  await h.run("discussions", "toggle");
  assert.equal(h.renderer.layoutRoot, h.native);
  await h.run("discussions", "toggle");
  await h.run("discuss", "topic-1");
  assert.deepEqual(h.opened, ["topic-1"]);
  await h.run("discuss", "missing");
  await h.run("discuss");
  await h.run("discussions", "invalid");
  assert.equal(h.notifications.length, 3);
  h.changed();
  await h.stop();
  assert.equal(h.renderer.layoutRoot, h.native);
  assert.equal(h.subscriptions(), 0);
  h.widget().dispose(); // resetExtensionUI follows shutdown
  h.widget().render(100);
  await settle();
  assert.equal(h.renderer.layoutRoot, h.native);
  await h.start();
  await settle();
  assert.equal(h.subscriptions(), 1);
  assert.equal(h.renderer.layoutRoot, h.native, "reload starts with the panel hidden again");
  await h.stop();
});

test("footer follows topic changes while the panel stays hidden", async () => {
  const items = topics(0);
  const h = harness("tui", items);
  await h.start();
  assert.deepEqual(h.statuses, []);
  items.push(topics(1)[0]);
  h.changed();
  await settle();
  assert.equal(h.renderer.layoutRoot, h.native);
  assert.deepEqual(h.statuses, ["Темы: 1 · 1 откр. · 1 непроч."]);
  h.changed();
  assert.equal(h.statuses.length, 1, "unchanged totals do not redraw the footer");
  items[0].status = "done";
  items[0].unread = false;
  h.changed();
  assert.equal(h.statuses.at(-1), "Темы: 1 · 1 зав.");
  items[0].id = "store-error";
  h.changed();
  assert.equal(h.statuses.at(-1), undefined, "diagnostic row is not counted as a discussion");
  items.length = 0;
  h.changed();
  assert.equal(h.statuses.length, 3);
  await h.stop();
});

test("entering message view marks the selected topic read once, in sidebar and overlay", async () => {
  for (const narrow of [false, true]) {
    const items = topics(3);
    const h = harness("tui", items);
    if (narrow) h.terminal.resize(80);
    await h.start();
    const pending = h.run("discussions");
    try {
      const panel = narrow ? h.panel() : h.renderer.layoutRoot.children[1];
      assert.ok(panel.select("topic-2"));
      assert.deepEqual(h.markedRead, [], "selecting a topic is not reading it");
      assert.equal(items[2].unread, true);
      panel.handleInput("\x1b[C");
      assert.deepEqual(h.markedRead, ["topic-2"]);
      assert.equal(items[2].unread, false);
      assert.equal(items[2].status, "done");
      assert.equal(items[0].unread, true);
      assert.match(h.statuses.at(-1)!, /1 непроч\.$/);
      items[2].unread = true; // a new message arrives after entering the view
      h.changed();
      panel.render(38);
      panel.handleInput("\x1b[B");
      panel.handleInput("\x1b[C");
      assert.deepEqual(h.markedRead, ["topic-2"]);
      assert.equal(items[2].unread, true);
      assert.deepEqual(h.opened, [], "reading does not open a pane");
    } finally {
      if (narrow) h.finish();
      await pending;
      await h.stop();
    }
  }
});

test("message view status shortcuts update the selected topic and footer in sidebar and overlay", async () => {
  for (const narrow of [false, true]) {
    const items = topics(2);
    const h = harness("tui", items);
    if (narrow) h.terminal.resize(80);
    await h.start();
    const pending = h.run("discussions");
    try {
      const panel = narrow ? h.panel() : h.renderer.layoutRoot.children[1];
      panel.select("topic-1");
      panel.handleInput("3");
      assert.equal(items[1].status, "deferred", "shortcuts do not apply in the list");
      panel.handleInput("\x1b[C");
      for (const [key, status, label] of [["3", "done", "Зав."], ["1", "open", "Откр."], ["2", "deferred", "Отл."]]) {
        panel.handleInput(key);
        assert.equal(items[1].status, status);
        assert.ok(panel.render(30).some((line: string) => line.includes(`[${key} ${label}]`)));
      }
      panel.handleInput("3");
      assert.equal(h.statuses.at(-1), "Темы: 2 · 1 откр. · 1 зав. · 1 непроч.");
      assert.equal(items[0].status, "open");
      assert.deepEqual(h.opened, []);
    } finally {
      if (narrow) h.finish();
      await pending;
      await h.stop();
    }
  }
});

test("message view archives and restores without closing, in sidebar and overlay", async () => {
  for (const narrow of [false, true]) {
    const items = [
      { ...topics(2)[0], archived: false },
      { ...topics(2)[1], archived: true },
    ];
    const h = harness("tui", items);
    if (narrow) h.terminal.resize(80);
    await h.start();
    const pending = h.run("discussions");
    try {
      const panel = narrow ? h.panel() : h.renderer.layoutRoot.children[1];
      const render = () => panel.render(30).join("\n");
      panel.handleInput("4");
      assert.equal(items[0].archived, false, "4 only acts in message view");
      panel.handleInput("\x1b[C");
      assert.match(render(), /\[4 В архив\]/);
      panel.handleInput("4");
      assert.equal(items[0].archived, true);
      assert.equal(h.statuses.at(-1), undefined);
      assert.match(render(), /Сообщения: 0.*\n[\s\S]*\[4 Вернуть из архива\]/);
      panel.handleInput("3");
      assert.equal(items[0].status, "done", "1–3 still act on the previewed topic after archiving");
      panel.handleInput("4");
      assert.equal(items[0].archived, false);
      assert.equal(h.statuses.at(-1), "Темы: 1 · 1 зав.");
      assert.match(render(), /\[4 В архив\]/);
      panel.handleInput("\x1b[D");
      panel.handleInput("a");
      panel.handleInput("\x1b[C");
      assert.match(render(), /\[4 Вернуть из архива\]/);
      panel.handleInput("4");
      assert.equal(items[1].archived, false);
      assert.equal(items[1].status, "deferred");
      assert.equal(h.statuses.at(-1), "Темы: 2 · 1 отл. · 1 зав.");
      panel.handleInput("\x1b[D");
      assert.match(render(), /Архив пуст/);
      assert.deepEqual(h.markedRead, ["topic-0", "topic-1"]);
      assert.deepEqual(h.opened, []);
    } finally {
      if (narrow) h.finish();
      await pending;
      await h.stop();
    }
  }
});

test("archive is separate from the main list and footer, in sidebar and overlay", async () => {
  for (const narrow of [false, true]) {
    const items = topics(2);
    const h = harness("tui", [{ ...items[0], title: "Archived topic", archived: true }, { ...items[1], title: "Active topic" }]);
    if (narrow) h.terminal.resize(80);
    await h.start();
    try {
      assert.deepEqual(h.statuses, ["Темы: 1 · 1 отл."]);
      for (const args of ["", "archive", ""]) {
        const pending = h.run("discussions", args);
        const panel = narrow ? h.panel() : h.renderer.layoutRoot.children[1];
        const lines = panel.render(38).join("\n");
        if (args) {
          assert.match(lines, /Архив · 1/);
          assert.match(lines, /Archived topic/);
          assert.doesNotMatch(lines, /Active topic/);
        } else {
          assert.match(lines, /Темы · 1/);
          assert.match(lines, /Active topic/);
          assert.doesNotMatch(lines, /Archived topic/);
        }
        if (narrow) h.finish();
        await pending;
      }
    } finally { await h.stop(); }
  }
});

test("narrow and unsupported renderers use a bounded temporary list, never a second sidebar", async () => {
  for (const unsupported of [false, true]) {
    const h = harness();
    if (unsupported) h.renderer.setLayoutRoot = undefined;
    else h.terminal.resize(80);
    await h.start();
    await settle();
    const pending = h.run("discussions");
    assert.equal(h.customCalls(), 1);
    await h.run("discussions");
    assert.equal(h.customCalls(), 1, "repeated command does not stack modal lists");
    assert.equal(h.renderer.layoutRoot, h.native);
    assert.ok(h.panel().render(72).every((line: string) => tui.visibleWidth(line) <= 72));
    h.panel().handleInput("\x1b[B");
    h.panel().handleInput("\r");
    await pending;
    assert.deepEqual(h.opened, ["topic-1"]);
    const second = h.run("discussions");
    await h.stop();
    await second;
    assert.equal(h.subscriptions(), 0);
  }
});

test("non-TUI lifecycle never mounts components or uses TUI factories", async () => {
  for (const mode of ["rpc", "json", "print"]) {
    const h = harness(mode);
    await h.start();
    await h.run("discussions");
    await h.run("discussions", "toggle");
    assert.equal(h.widget(), undefined);
    assert.equal(h.subscriptions(), 0);
    assert.equal(h.customCalls(), 0);
    assert.deepEqual(h.statuses, []);
    await h.stop();
  }
});

test("default loader registers store tools and lifecycle without starting resources in its factory", () => {
  const handlers = new Map();
  const commands = new Map();
  const tools: string[] = [];
  extension({ on: (name: string, fn: Function) => handlers.set(name, fn), registerCommand: (name: string, value: unknown) => commands.set(name, value), registerTool: (tool: any) => tools.push(tool.name) });
  assert.deepEqual([...commands.keys()], ["discussions", "discuss"]);
  assert.ok(handlers.has("before_agent_start"));
  assert.equal(tools.length, 11);
  assert.ok(tools.includes("discussions_watch"));
  assert.ok(tools.includes("discussions_watch_read"));
});

test("actual Pi extension loader accepts index.ts without registration errors", async () => {
  const { loadExtensions } = await jiti.import(join(agentDist, "core/extensions/loader.js"));
  const result = await loadExtensions([fileURLToPath(new URL("./index.ts", import.meta.url))], process.cwd());
  assert.deepEqual(result.errors, []);
  assert.equal(result.extensions.length, 1);
  assert.deepEqual([...result.extensions[0].commands.keys()], ["discussions", "discuss"]);
  assert.equal(result.extensions[0].tools.size, 11);
});
