import test from "node:test";
import assert from "node:assert/strict";
import { DiscussionsPanel, displayText, topics, theme, tui } from "./test-support.ts";

for (const width of [1, 2, 8, 30, 38, 80]) {
  test(`panel bounds, Unicode and selection at width ${width}`, () => {
    const items = topics();
    let height = 24;
    const opened: string[] = [];
    let leaves = 0, hides = 0;
    const panel = new DiscussionsPanel({ list: () => items }, theme, () => height, {
      open: (id: string) => opened.push(id), leave: () => leaves++, hide: () => hides++, render() {},
    });
    for (height of [1, 5, 10, 24, 40]) {
      const lines = panel.render(width);
      assert.ok(lines.length <= height);
      assert.ok(lines.every((line: string) => tui.visibleWidth(line) <= width));
    }
    panel.handleInput("\x1b[F"); // End
    assert.equal(panel.selection, "topic-29");
    panel.handleInput("\r");
    assert.deepEqual(opened, ["topic-29"]);
    panel.handleInput("\x1b");
    panel.handleInput("\t");
    panel.handleInput("h");
    assert.equal(leaves, 2);
    assert.equal(hides, 1);
    assert.equal(panel.select("missing"), false);
    items.pop();
    assert.equal(panel.selection, "topic-0", "deleted selection reconciles by ID");
    panel.dispose();
    panel.handleInput("\r");
    assert.deepEqual(panel.render(width), []);
    assert.equal(opened.length, 1);
  });
}

test("status, unread and source state are displayed independently; no read mutation", () => {
  const items = topics(3);
  items[2].unread = true;
  const before = structuredClone(items);
  const panel = new DiscussionsPanel({ list: () => items }, theme, () => 24, { open() {}, leave() {}, hide() {}, render() {} });
  panel.select("topic-2");
  const output = panel.render(60).join("\n");
  assert.match(output, /завершена · не прочитана/);
  assert.match(output, /PR merged · тред resolved/);
  assert.deepEqual(items, before);
});

test("status colors are independent of the Pi palette and only unread topics show a dot", () => {
  const items = topics(3);
  const colors: Record<string, number> = { accent: 36, warning: 33, success: 32, border: 37, dim: 90 };
  const ansiTheme = {
    ...theme,
    fg: (color: string, text: string) => `\x1b[${colors[color]}m${text}\x1b[39m`,
    style: (text: string, options: Parameters<typeof tui.styleText>[1]) => tui.styleText(text, options, "truecolor"),
    bg: (color: string, text: string) => {
      assert.equal(color, "selectedBg");
      return `\x1b[44m${text}\x1b[49m`;
    },
  };
  const panel = new DiscussionsPanel({ list: () => items }, ansiTheme, () => 24, { open() {}, leave() {}, hide() {}, render() {}, setStatus() {} });
  panel.select("topic-1");
  const output = panel.render(38);
  assert.ok(output[1].includes("\x1b[38;2;244;199;107m● Тема 0"));
  assert.match(output[2], /│\x1b\[39m\x1b\[44m\x1b\[36m›\x1b\[39m \x1b\[38;2;176;176;176m  Тема 1[^\n]*…\x1b\[39m\x1b\[49m/);
  assert.doesNotMatch(output[2], /[●○]|\x1b\[0m/);
  assert.ok(output[3].includes("\x1b[38;2;111;214;160m● Тема 2"));
  assert.ok(output.every((line: string) => tui.visibleWidth(line) <= 38));
  items[1].unread = true;
  assert.ok(panel.render(38)[2].includes("\x1b[38;2;176;176;176m● Тема 1"));
  panel.handleInput("\x1b[C");
  assert.ok(panel.render(38).join("\n").includes("\x1b[38;2;176;176;176m[2 Отл.]"));
});

test("Right renders message markers from the source; Left restores selection", () => {
  const items = topics(2);
  const opened: string[] = [];
  let messages = [
    { body: "первое сообщение\n\x1b[2Jследующая строка", unread: false },
    { body: "последнее сообщение", unread: true },
  ];
  const panel = new DiscussionsPanel({
    list: () => items,
    messages: (id: string) => id === "topic-0" ? messages : [],
  }, theme, () => 5, { open: (id: string) => opened.push(id), leave() {}, hide() {}, render() {} });
  panel.handleInput("\x1b[C"); // Right
  const initial = panel.render(30);
  assert.match(initial.join("\n"), /Сообщения: 2 · ● 1/);
  assert.match(initial[2], /1\. первое сообщение/);
  assert.doesNotMatch(initial[2], /●/);
  assert.match(initial.join("\n"), /следующая строка/);
  assert.ok(!initial.join("").includes("\x1b[2J"));
  panel.handleInput("\x1b[B"); // scroll
  const scrolled = panel.render(30);
  assert.notDeepEqual(scrolled, initial);
  panel.handleInput("\x1b[F"); // End
  const last = panel.render(30);
  assert.match(last.join("\n"), /● 2\. последнее сообщение/);
  assert.ok(last.every((line: string) => tui.visibleWidth(line) <= 30));
  assert.deepEqual(opened, []);
  assert.equal(items[0].unread, true);
  panel.handleInput("\x1b[D"); // Left
  assert.match(panel.render(30).join("\n"), /Темы · 2/);
  assert.equal(panel.selection, "topic-0");
  panel.handleInput("\x1b[C");
  messages = [{ body: "всё прочитано", unread: false }];
  const read = panel.render(38).join("\n");
  assert.match(read, /Сообщения: 1[\s\S]*всё прочитано/);
  assert.doesNotMatch(read, /● 0/);
  messages = [];
  assert.match(panel.render(38).join("\n"), /Сообщений пока нет/);
  panel.handleInput("\r");
  assert.deepEqual(opened, ["topic-0"]);
});

test("list leaves room for seven topics at height ten and keeps distinguishing title and selected metadata", () => {
  const items = topics(30).map((item, i) => ({
    ...item, title: `SS-12345 · P2 · Тема №${i}`, summary: "Длинное описание. ".repeat(30),
  }));
  let height = 10;
  const panel = new DiscussionsPanel({ list: () => items }, theme, () => height, { open() {}, leave() {}, hide() {}, render() {} });
  const short = panel.render(30);
  assert.equal(short.length, height);
  assert.equal(short.filter((line: string) => line.includes("Тема №")).length, 7);
  assert.match(short[1], /› ● Тема №0/);
  assert.doesNotMatch(short[1], /SS-12345/);
  assert.match(short[8], /SS-12345 · P2 · открыта/);
  assert.match(short[9], /→ Сообщения · Enter Открыть/);
  assert.doesNotMatch(short.join("\n"), /Длинное описание/);
  height = 24;
  const tall = panel.render(38);
  assert.ok(tall.filter((line: string) => line.includes("Тема №")).length > 12);
  assert.equal(tall.filter((line: string) => line.includes("описание")).length, 2);
});

test("preview wraps its title, shows progress through long messages, and keeps navigation visible", () => {
  const item = { ...topics(1)[0], title: "SS-12345 · P2 · Фильтр сбрасывается при смене вкладки" };
  let height = 10;
  const panel = new DiscussionsPanel({
    list: () => [item],
    messages: () => [{ body: Array.from({ length: 20 }, (_, i) => `Строка ${i + 1}`).join("\n"), unread: false }],
  }, theme, () => height, { open() {}, leave() {}, hide() {}, render() {}, setStatus() {}, setArchived() {} });
  panel.handleInput("\x1b[C");
  const first = panel.render(30);
  assert.match(first[0], /SS-12345/);
  assert.match(first[1], /при смене .*…/);
  assert.match(first.join("\n"), /↕ 1–4\/20/);
  assert.match(first.at(-1), /← Назад · Enter Открыть/);
  panel.handleInput("\x1b[F");
  const last = panel.render(30);
  assert.match(last.join("\n"), /↕ 17–20\/20/);
  assert.match(last.join("\n"), /Строка 20/);
  assert.match(last.at(-1), /← Назад · Enter Открыть/);
  height = 30;
  assert.doesNotMatch(panel.render(38).join("\n"), /↕/);
});

test("source data cannot emit terminal escapes, controls or bidi overrides", () => {
  const text = "hello\x1b]52;c;bad\x07\x1b[2J\x1b[31mred\x1b[0m\n\t\r\x00\x9b\u202eevil";
  assert.equal(/[\x00-\x1f\x7f-\x9f\u202e]/.test(displayText(text)), false);
  const panel = new DiscussionsPanel({ list: () => [{ ...topics(1)[0], title: text, summary: text, sourceState: text }] }, theme, () => 24, { open() {}, leave() {}, hide() {}, render() {} });
  assert.equal(/[\x00-\x1f\x7f-\x9f\u202e]/.test(panel.render(38).join("")), false);
});
