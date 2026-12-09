import test from "node:test";
import assert from "node:assert/strict";
import { FullscreenDiscussionsAdapter, DiscussionsPanel, theme, topics, settle } from "./test-support.ts";

// Fault-injection unit tests. Renderer integration lives in fullscreen.integration.test.ts.
function panel() {
  return new DiscussionsPanel({ list: () => topics(1) }, theme, () => 24, { open() {}, leave() {}, hide() {}, render() {} });
}

test("capability checks reject incomplete renderers without touching native layout", () => {
  const root = { render: () => ["native"], invalidate() {} };
  for (const missing of ["mode", "layoutRoot", "setLayoutRoot", "getFocusedComponent", "setFocus", "terminal"]) {
    const renderer: any = { mode: "fullscreen", layoutRoot: root, terminal: { columns: 140, rows: 32 }, setLayoutRoot() { throw new Error("must not be called"); }, getFocusedComponent: () => null, setFocus() {}, requestRender() {} };
    delete renderer[missing];
    const adapter = new FullscreenDiscussionsAdapter(renderer, panel());
    assert.equal(adapter.focus(), false);
    if (missing !== "layoutRoot") assert.equal(renderer.layoutRoot, root);
    adapter.dispose();
  }
});

test("a failed layout write rolls back if it partly succeeded, disables retry and preserves chat", async () => {
  const root = { render: () => ["native"], invalidate() {} };
  let writes = 0, warnings = 0;
  const renderer: any = {
    mode: "fullscreen", layoutRoot: root, terminal: { columns: 140, rows: 32 },
    getFocusedComponent: () => null, setFocus() {}, requestRender() {},
    setLayoutRoot(value: unknown) {
      writes++;
      this.layoutRoot = value;
      if (value !== root) throw new Error("unsupported layout");
    },
  };
  const adapter = new FullscreenDiscussionsAdapter(renderer, panel(), () => warnings++);
  assert.equal(adapter.focus(), false);
  assert.equal(renderer.layoutRoot, root);
  assert.equal(warnings, 1);
  adapter.observe();
  await settle();
  adapter.reconcile();
  assert.equal(writes, 2, "one rejected mount plus one rollback, no retry loop");
  adapter.dispose();
  adapter.dispose();
});
