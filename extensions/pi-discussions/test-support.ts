import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { DiscussionSummary } from "./panel.ts";

// Same NODE_PATH runner convention as adjacent extension tests; no installed package changes.
const require = createRequire(import.meta.url);
const { createJiti } = require("jiti");
const tuiPath = require.resolve("@earendil-works/pi-tui");
export const jiti = createJiti(import.meta.url, { alias: {
  "@earendil-works/pi-tui": tuiPath,
  "@earendil-works/pi-coding-agent": join(dirname(tuiPath), "../../pi-coding-agent/dist/index.js"),
  "typebox/value": require.resolve("typebox/value"), "typebox": require.resolve("typebox"),
} });
export const tui = await jiti.import("@earendil-works/pi-tui");
export const agentDist = join(dirname(tuiPath), "../../pi-coding-agent/dist");
export const { DiscussionsPanel, displayText } = await jiti.import("./panel.ts");
export const { FullscreenDiscussionsAdapter, MIN_COLUMNS, PANEL_WIDTH } = await jiti.import("./fullscreen-adapter.ts");
export const { registerDiscussions, default: extension } = await jiti.import("./index.ts");
export const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
export const topics = (length = 30): DiscussionSummary[] => Array.from({ length }, (_, i) => ({
  id: `topic-${i}`, title: `Тема ${i} 漢字 🐈 ${"название ".repeat(8)}`,
  summary: `Описание ${i}: ${"проверить состояние ".repeat(20)}`,
  status: (["open", "deferred", "done"] as const)[i % 3], unread: i % 2 === 0,
  sourceState: i % 3 === 2 ? "PR merged · тред resolved" : undefined,
}));

/** Real renderer input/output boundary, with no tty, OS clipboard or network. */
export class FakeTerminal {
  columns = 140;
  rows = 32;
  kittyProtocolActive = false;
  output: string[] = [];
  input: (data: string) => void = () => {};
  resizeHandler: () => void = () => {};
  start(input: (data: string) => void, resize: () => void) { this.input = input; this.resizeHandler = resize; }
  stop() { this.input = () => {}; }
  drainInput() { return Promise.resolve(); }
  write(data: string) { this.output.push(data); }
  resize(columns: number, rows = this.rows) { this.columns = columns; this.rows = rows; this.resizeHandler(); }
  moveBy() {} hideCursor() {} showCursor() {} clearLine() {} clearFromCursor() {} clearScreen() {}
  setTitle() {} setProgress() {} setProgramStatus() {}
}
export const settle = async () => { await new Promise<void>((resolve) => setImmediate(resolve)); };
