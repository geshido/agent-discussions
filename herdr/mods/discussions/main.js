import { View, div, svg } from "gpui-kit";
import { Button, Link, h_flex, v_flex } from "gpui-base";
import {
  appHome, checking, closeOverlay, exec, focused, layout, openOverlay, panes,
  props, run, setShared, shared, spaces, terminals, theme, watchFolder, window,
} from "herdr";

const PANEL = "discussions-panel";
const FOLDED_PANEL = "discussions-folded";
const RAIL_PANEL = "discussions-rail-panel";
const MOD = "discussions";
const STATUSES = [
  ["open", "Open"], ["deferred", "Deferred"], ["done", "Done"], ["archived", "Archive"],
];
const PAGE_SIZE = 24;
const POLL_INTERVAL = 4000;

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
}

function location() {
  const focus = focused();
  if (!focus?.pane || !focus.terminal || !focus.cwd) return null;
  const space = spaces().find((item) => item.id === focus.space);
  if (!space) return null;
  return { pane: focus.pane, cwd: focus.cwd, machine: space.machine ?? null };
}

function locationKey(target) {
  return target ? JSON.stringify([target.machine, target.cwd]) : "";
}

function clean(value) {
  return String(value ?? "").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");
}

async function stateCommand(target, action, args = {}) {
  const result = await exec("sh", [
    "-c", 'exec node "${DISCUSSIONS_SKILL_DIR:-$HOME/.agents/skills/discussions}/scripts/discussion-state.cjs" "$@"',
    "discussions", action, JSON.stringify(args),
  ], { cwd: target.cwd, on: target.machine, timeout: action === "desktop-open" ? 55000 : 10000 });
  if (result.code !== 0) throw new Error(clean(result.stderr || result.stdout || action).trim().slice(0, 1000));
  return JSON.parse(result.stdout);
}

async function appCommand(name, args) {
  const result = await exec("/usr/bin/env", [
    `HERDR_APP_HOME=${appHome()}`, "herdr-app", "do", name, JSON.stringify(args),
  ], { timeout: 8000 });
  if (result.code !== 0) throw new Error(clean(result.stderr || result.stdout || name).trim().slice(0, 500));
  return JSON.parse(result.stdout);
}

function activeFork(launch, machine) {
  const address = launch.terminal && (machine ? `${machine}/${launch.terminal}` : launch.terminal);
  const localAddress = (value) => machine ? value.startsWith(`${machine}/`) : !value.includes("/");
  return terminals().find((terminal) => {
    if (terminal.state !== "live" || typeof terminal.address !== "string" || !localAddress(terminal.address)) return false;
    if (address) return terminal.address === address;
    const argv = terminal.argv;
    if (!Array.isArray(argv)) return false;
    return launch.program === "pi"
      ? argv.some((arg, index) => arg === "--session" && argv[index + 1] === launch.session)
      : argv.some((arg, index) => arg === "resume" && argv[index + 1] === launch.session);
  })?.address;
}

function statusOf(topic) {
  return topic.archived ? "archived" : topic.status;
}

function button(t, id, label, action, selected, count = 0) {
  return h_flex().id(id).h(25).px(7).flex_none().items_center().justify_center().rounded(6).text_size(11.5)
    .text_color(selected ? t.foreground : t.muted).when(Boolean(selected), (el) => el.bg(t.selected))
    .hover((el) => el.bg(t.hover).text_color(t.foreground)).cursor_pointer()
    .accessibility_label(count > 0 ? `${label} ${count}` : label).on_click(action).child(label)
    .when(count > 0, (el) => el.gap(4).child(div().text_color(t.accent).child(String(count))));
}

export default class Discussions extends View {
  init(options, cx) {
    this.options = options ?? props() ?? {};
    this.part = this.options.part ?? "panel";
    this.status = "open";
    this.catalog = [];
    this.exists = false;
    this.page = 0;
    this.key = "";
    this.error = "";
    this.request = 0;
    if (checking() || this.part === "rail" || this.part === "folded") return;
    if (this.part === "detail") {
      this.detailAction("mark-read", {}, cx);
    } else {
      cx.timer.every(POLL_INTERVAL, (timer) => {
        if (!window()?.visible) return;
        const target = this.target();
        if (this.part === "detector") this.probe(target, timer);
        else if (!target || !this.panelVisible()) this.pausePanel();
        else if (!this.watcher) this.load(target, timer);
      });
    }
  }

  close() {
    this.closed = true;
    this.watcher?.cancel();
  }

  target() {
    return this.options.target ?? location();
  }

  panelVisible() {
    if (this.options.overlay) return true;
    const root = layout();
    return !findNode(root, "sidebar")?.hidden && !findNode(root, PANEL)?.hidden;
  }

  updateLocation(target, cx) {
    const key = locationKey(target);
    if (key === this.key) return;
    this.key = key;
    this.request++;
    this.watcher?.cancel();
    this.watcher = undefined;
    this.catalog = [];
    this.error = "";
    this.exists = false;
    if (this.part === "detector") this.probe(target, cx);
    else this.refreshOnShow = true;
  }

  probe(target, cx) {
    const request = this.request;
    if (!target || this.probing === request) return;
    this.probing = request;
    cx.spawn(async (task) => {
      try {
        const result = await exec("test", ["-d", "discussions"], { cwd: target.cwd, on: target.machine, timeout: 3000 });
        if (this.closed || request !== this.request) return;
        this.exists = result.code === 0;
        task.notify();
      } catch {
        if (this.closed || request !== this.request) return;
        this.exists = false;
        task.notify();
      } finally {
        if (request === this.request) this.probing = undefined;
      }
    });
  }

  foldKey() {
    return JSON.stringify(["sidebar.discussions.folded", shared("layout")]);
  }

  syncVisibility(root, narrow) {
    const folded = Boolean(findNode(root, FOLDED_PANEL)) && shared(this.foldKey()) === true;
    const visible = [
      [PANEL, this.exists && !narrow && !folded],
      [FOLDED_PANEL, this.exists && !narrow && folded],
      [RAIL_PANEL, this.exists && narrow],
    ];
    for (const [id, show] of visible) {
      const panel = findNode(root, id);
      if (panel && Boolean(panel.hidden) === show) run(show ? "layout.show" : "layout.hide", { id });
    }
  }

  pausePanel() {
    this.watcher?.cancel();
    this.watcher = undefined;
    this.refreshOnShow = true;
  }

  load(target, cx) {
    if (this.closed) return;
    const request = this.request;
    if (this.loading === request) { this.reloadAfter = request; return; }
    this.loading = request;
    cx.spawn(async (task) => {
      try {
        const catalog = await stateCommand(target, "catalog");
        if (request !== this.request || this.closed) return;
        this.catalog = catalog;
        this.error = "";
      } catch (error) {
        if (request !== this.request || this.closed) return;
        this.error = clean(error.message);
      } finally {
        if (this.loading === request) this.loading = undefined;
      }
      if (request !== this.request || this.closed) return;
      if (this.reloadAfter === request) {
        this.reloadAfter = undefined;
        this.load(target, task);
      }
      task.notify();
    });
  }

  watch(target, cx) {
    if (this.watcher || this.watchFailed === this.request || target.machine) return;
    const watcher = watchFolder(`${target.cwd}/discussions`);
    this.watcher = watcher;
    const request = this.request;
    cx.spawn(async (task) => {
      try {
        const changed = await watcher;
        if (this.watcher !== watcher || this.closed || request !== this.request) return;
        this.watcher = undefined;
        if (!changed.length) return;
        this.load(target, task);
        task.notify();
      } catch {
        if (this.watcher !== watcher) return;
        this.watcher = undefined;
        this.watchFailed = request;
      }
    });
  }

  details(target, object, topic) {
    openOverlay({ mod: MOD, kind: "dialog", width: 650, height: 525,
      props: { part: "detail", target, parentOverlay: this.options.overlay, objectKey: object.objectKey, title: topic.title, id: topic.id } });
  }

  detailAction(action, args, cx) {
    if (this.busy || checking()) return;
    this.busy = action;
    this.error = "";
    cx.notify();
    cx.spawn(async (task) => {
      try {
        this.topic = await stateCommand(this.options.target, action, {
          objectKey: this.options.objectKey, id: this.options.id, ...args,
        });
      } catch (error) {
        this.error = clean(error.message);
      } finally {
        this.busy = null;
        if (!this.closed) task.notify();
      }
    });
  }

  openSession(cx) {
    if (!this.topic || this.busy || checking()) return;
    this.busy = "open";
    this.error = "";
    cx.notify();
    const target = this.options.target;
    cx.spawn(async (task) => {
      try {
        if (!panes().some((pane) => pane.pane === target.pane && pane.terminal && pane.cwd === target.cwd)) {
          throw new Error("The source pane is no longer in this directory.");
        }
        const launch = await stateCommand(target, "desktop-open", {
          objectKey: this.options.objectKey, id: this.options.id,
        });
        if (this.closed) return;
        const address = activeFork(launch, target.machine);
        if (address) {
          if (panes().some((pane) => pane.terminal === address)) run("pane.focus", { terminal: address });
          else run("terminal.peek", { terminal: address });
        } else {
          if (launch.terminal) throw new Error("The running Pi fork could not be located in this Herdr window.");
          if (!panes().some((pane) => pane.pane === target.pane && pane.terminal && pane.cwd === target.cwd)) {
            throw new Error("The source pane changed while the session was being prepared.");
          }
          await appCommand("pane.split", { pane: target.pane, direction: "right", argv: launch.argv });
        }
        if (!this.closed) {
          closeOverlay(this.options.overlay);
          if (this.options.parentOverlay) closeOverlay(this.options.parentOverlay);
        }
      } catch (error) {
        this.error = clean(error.message);
      } finally {
        this.busy = null;
        if (!this.closed) task.notify();
      }
    });
  }

  rail(t, target) {
    return h_flex().size_full().justify_center().items_center()
      .child(button(t, "discussions-rail", "●", () => openOverlay({
        mod: MOD, kind: "dialog", width: 410, height: 350, props: { part: "panel", target },
      })).tooltip("Discussions"));
  }

  heading(t, total, folded = false) {
    const foldable = !this.options.overlay && Boolean(findNode(layout(), FOLDED_PANEL));
    const label = `${folded ? "Expand" : "Collapse"} Discussions`;
    const heading = foldable ? Button.new("discussions-heading").flex() : h_flex();
    return heading.h(25).flex_none().px(7).gap(6).items_center().text_color(t.dim).font_medium()
      .when(foldable, el => el.rounded(6).hover(style => style.bg(t.hover).text_color(t.foreground)).focus(style => style.bg(t.selected))
        .cursor_pointer().tooltip(label).accessibility_label(label)
        .on_click(() => setShared(this.foldKey(), !folded))
        .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(12)))
      .child("Discussions")
      .when(total > 0, el => el.child(String(total)));
  }

  panel(t, target) {
    if (!target) return div();
    const counts = { open: 0, deferred: 0, done: 0, archived: 0 };
    let total = 0;
    const rows = this.catalog.flatMap((object) => {
      total += object.topics.length;
      const topics = object.topics.filter((topic) => {
        const status = statusOf(topic);
        counts[status]++;
        return status === this.status;
      }).sort((a, b) => Number(b.unread) - Number(a.unread) || b.updatedAt - a.updatedAt);
      if (!topics.length) return [];
      return [
        div().px(7).pt(4).text_size(11).truncate().text_color(t.dim).child(clean(object.slug)),
        ...topics.map((topic) => h_flex().id(topic.id).h(25).px(7).gap(6).min_w(0).flex_none().items_center().rounded(5)
          .cursor_pointer().hover((el) => el.bg(t.hover)).tooltip(clean(topic.title)).on_click(() => this.details(target, object, topic))
          .child(div().size(5).flex_none().rounded(3).bg(topic.unread ? t.accent : t.dim))
          .child(div().min_w(0).flex_1().truncate().text_color(topic.unread ? t.foreground : t.muted).child(clean(topic.title)))),
      ];
    });

    return v_flex().id("discussions-panel-body").size_full().min_h(0).px(8).pt(3).text_size(12.5)
      .child(this.heading(t, total))
      .child(h_flex().flex_none().flex_wrap().gap(1).pb(3).children(STATUSES.map(([key, label]) =>
        button(t, `filter-${key}`, label, (_event, cx) => { this.status = key; cx.notify(); }, this.status === key, counts[key]))))
      .child(v_flex().id("discussions-topics").min_h(0).flex_1().overflow_y_scrollbar().mode("hover")
        .children(rows.length && !this.error ? rows : [
          div().px(7).pt(5).text_color(t.dim).child(this.error || (this.loading !== undefined ? "Loading…" : "No topics")),
        ]));
  }

  detail(t) {
    const topic = this.topic;
    const sources = topic?.sources ?? [];
    const links = [...new Set(sources.map((source) => source.url)
      .filter((url) => typeof url === "string" && /^https?:\/\/[^/\s?#]+(?:[/?#]\S*)?$/i.test(url)))];
    const messages = sources.flatMap((source) => source.messages.map((message) => ({ source, message })));
    const pageCount = Math.max(1, Math.ceil(messages.length / PAGE_SIZE));
    const page = Math.min(this.page, pageCount - 1);
    const visible = messages.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
    return v_flex().size_full().min_h(0).p(12).gap(8).text_color(t.foreground)
      .child(h_flex().flex_none().items_center().justify_between().gap(8)
        .child(div().min_w(0).flex_1().truncate().font_medium().text_size(15).child(clean(topic?.title ?? this.options.title)))
        .child(button(t, "close", "Close", () => closeOverlay(this.options.overlay))))
      .when(topic != null, (el) => el.child(h_flex().gap(4).flex_none().items_center()
        .children(STATUSES.map(([key, label]) => button(t, `set-${key}`, label, (_event, cx) => {
          if (statusOf(topic) === key) return;
          const patch = key === "archived" ? { archived: true }
            : topic.archived && topic.status === key ? { archived: false } : { status: key, archived: false };
          this.detailAction("status", patch, cx);
        }, statusOf(topic) === key)))
        .child(div().flex_1())
        .child(button(t, "open-topic-session", this.busy === "open" ? "Opening…" : "Open session",
          (_event, cx) => this.openSession(cx)))))
      .when(Boolean(this.error), (el) => el.child(div().text_size(12).text_color(t.failed ?? t.blocked).child(this.error)))
      .child(v_flex().id(`discussion-messages-${page}`).min_h(0).flex_1().gap(8).overflow_y_scrollbar().mode("hover")
        .when(links.length > 0, (el) => el.child(v_flex().gap(3)
          .child(div().text_size(11).font_medium().text_color(t.dim).child("Links"))
          .children(links.map((url) => Link.new(url).href(url).text_size(12.5).text_color(t.accent)
            .hover((style) => style.underline()).cursor_pointer().tooltip(url)
            .child(div().min_w(0).truncate().child(url))))))
        .when(Boolean(topic?.summary), (el) => el.child(div().text_size(12.5).text_color(t.muted).child(clean(topic.summary))))
        .when(!messages.length, (el) => el.child(div().text_size(12).text_color(t.dim)
          .child(this.busy ? "Loading…" : "No messages")))
        .children(visible.map(({ source, message }, index) => v_flex().id(`message-${index}`).p(9).gap(4).rounded(6).bg(t.hover)
          .child(div().text_size(11).text_color(t.dim).truncate().tooltip(clean(source.externalKey))
            .child(`${clean(message.author)} · ${clean(source.externalKey)}`))
          .child(div().text_size(13).whitespace_normal().child(clean(message.body))))))
      .when(pageCount > 1, (el) => el.child(h_flex().flex_none().gap(6).items_center().justify_end()
        .when(page > 0, (bar) => bar.child(button(t, "previous", "Previous", (_event, cx) => { this.page = page - 1; cx.notify(); })))
        .child(div().text_size(11).text_color(t.dim).child(`${page + 1} / ${pageCount}`))
        .when(page + 1 < pageCount, (bar) => bar.child(button(t, "next", "Next", (_event, cx) => { this.page = page + 1; cx.notify(); })))));
  }

  render(cx) {
    const t = theme();
    if (this.part === "detail") return this.detail(t);
    const target = this.target();
    if (this.part === "rail") return target ? this.rail(t, target) : div();
    if (this.part === "folded") return target ? v_flex().px(8).pt(3).text_size(12.5).child(this.heading(t, 0, true)) : div();
    const root = layout();
    const narrow = (findNode(root, "sidebar")?.size?.px ?? 268) < 160;
    if (!checking()) {
      this.updateLocation(target, cx);
      if (this.part === "detector") this.syncVisibility(root, narrow);
      else if (target && this.panelVisible() && window()?.visible) {
        if (this.refreshOnShow) {
          this.refreshOnShow = false;
          this.load(target, cx);
        }
        this.watch(target, cx);
      } else this.pausePanel();
    }
    return this.part === "detector" ? div() : this.panel(t, target);
  }
}
