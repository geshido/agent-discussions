# Pi extension

Install the [Discussions skill](../../README.md#install), then copy this directory to the active Pi agent directory as `extensions/pi-discussions`. A default installation uses `~/.pi/agent`. If you set `PI_CODING_AGENT_DIR`, install it there instead. Run `/reload` in an open Pi session to load the extension.

- `/discussions` opens the panel. Use Right to preview a selected topic, Left to return, and Enter to open its session.
- `/discuss <id>` creates a native session fork on first use and reuses the saved session on repeat.
- `discussions_watch`, `discussions_ingest` and the other tools use the shared store in the installed skill. The optional `pi-watch` extension can deliver events to the main Pi session.

The extension supports opening sessions in Herdr and Rex. Opening a Pi topic from the Herdr sidebar uses the SDK from Pi's managed installation (`install/current-version`). Pi UI commands and tools are loaded by Pi itself.

Run the suite with Node.js 22.19+ and the modules from your managed Pi installation:

```sh
pi_agent="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
DISCUSSIONS_SKILL_DIR="$PWD/skills/discussions" \
  NODE_PATH="$pi_agent/install/releases/$(cat "$pi_agent/install/current-version")/node_modules" \
  node --test extensions/pi-discussions/*.test.ts
```

The desktop launch test uses the installed Pi adapter in that agent directory. Install the extension from this checkout before running that test.
