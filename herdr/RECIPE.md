# Discussions

Discussions is a collapsible left sidebar panel that follows the focused terminal. It groups topics by the watched object, shows status counts, and opens a dialog with messages, source links and a button for the topic session.

![Discussions](preview.png)

## What you see

The panel uses the sidebar theme and starts at 208 px high. A header shows the overall topic count. The Open, Deferred, Done and Archive buttons show counts in the accent color when their status has topics. Below them, group headings display each object's slug. A bright dot marks an unread topic. The list scrolls within the panel.

The topic dialog is 650 × 525 px. It shows the title, status controls and Open session at the top. Source links and messages appear below. Long histories have Previous and Next buttons.

## How it behaves

Focus a terminal whose working directory has a `discussions/` directory to show the panel. Pick a status filter, then click a topic to read it. Opening the dialog marks the topic read. Changing its status updates the sidebar and keeps the dialog open. Clicking a source link opens it in your browser. Open session creates a fork from the saved base session or brings back the topic's existing session. The header folds the panel, and in a narrow sidebar the rail button opens a compact list. A layout divider can resize the panel.

## Built from

Use [the four blocks in the layout guide](../docs/herdr-layout.md). All use `mods/discussions/main.js` with `part` set to `panel`, `folded`, `rail` or `detector`. The view opens its own overlay with `part: "detail"`. It uses the layout's colors and the chevron assets from the shipped `workspace-chrome` mod.

The detector uses `focused()`, `spaces()` and `exec("test", …)` to check the working directory. It calls `layout.show` and `layout.hide` on the sidebar blocks and remembers the fold state in shared data. The panel uses `watchFolder` on local paths and polls every four seconds when a watcher is unavailable or the pane runs remotely. The mod invokes the skill's `discussion-state.cjs` via Node from the pane's working directory. It uses `openOverlay`, `pane.focus`, `terminal.peek` and `herdr-app do pane.split` to display and open topics.

## Watch out

Keep the block IDs in the [layout guide](../docs/herdr-layout.md). The detector has zero height and belongs outside the sidebar. The CLI must be installed wherever the selected terminal runs, with Node.js 22.19 or later on PATH. Codex forks require `codex`. Pi forks require the optional Pi extension. The panel accepts zero or more HTTP(S) source links and shows each URL once. Dialog history shows 24 messages per page.

## Done when

- A directory with sample discussions shows the sidebar panel, topic groups and counts. Switching to a directory without discussions hides it.
- Selecting a topic shows its messages and source links. Marking it read and moving it between statuses updates the list.
- Folding the panel, narrowing the sidebar and dragging the divider work in a layout with all four blocks.
- A topic with a saved base session can open a fork, then reuse the same session.
