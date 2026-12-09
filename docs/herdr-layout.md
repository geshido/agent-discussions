# Add Discussions to a Herdr layout

1. Install the [skill](../README.md#install) on the machine that holds the working directory. Copy `herdr/mods/discussions/` to `$HERDR_APP_HOME/mods/discussions/`. Herdr defaults to `~/.config/herdr-app` when `HERDR_APP_HOME` is unset.
2. Duplicate the standard layout with `herdr-app do layout.clone '{"name":"main","as":"discussions-layout"}'`, or edit your existing personal layout. The node names below are from the standard layout.
3. Append these two blocks to `sidebar-lists.children`. Set `resizable` on that column to `true` and add a divider such as `{"width":1,"color":"border","hover":"accent"}` if you want to drag the boundary above Discussions.

```json
[
  {
    "id": "discussions-panel",
    "type": "block",
    "size": {"px": 208},
    "min": 96,
    "hidden": true,
    "content": {"mod": "discussions", "props": {"part": "panel"}}
  },
  {
    "id": "discussions-folded",
    "type": "block",
    "size": {"px": 30},
    "hidden": true,
    "content": {"mod": "discussions", "props": {"part": "folded"}}
  }
]
```

4. Add this block to `sidebar.children` before `sidebar-footer`. The sidebar node must be named `sidebar` so the mod can detect narrow mode.

```json
{
  "id": "discussions-rail-panel",
  "type": "block",
  "size": {"px": 32},
  "hidden": true,
  "content": {"mod": "discussions", "props": {"part": "rail"}}
}
```

5. Append the detector to `work.children`, outside the sidebar so it can run while the sidebar is hidden.

```json
{
  "id": "discussions-detector",
  "type": "block",
  "size": {"px": 0},
  "content": {"mod": "discussions", "props": {"part": "detector"}}
}
```

6. Run `herdr-app check "${HERDR_APP_HOME:-$HOME/.config/herdr-app}/mods/discussions"`. Focus a terminal with a `discussions/` directory, for example the [demo](../README.md#try-it-with-sample-discussions). Use `herdr-app status` to check layout or mod errors.
