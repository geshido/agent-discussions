# Agent Discussions

Keep review threads and other discussions in the working directory where you handle them. A Codex or Pi agent can import messages from a source. The Herdr sidebar shows the discussions for the focused pane, with status counts, source links, message history and a shortcut to the session for each topic.

![Discussions in the Herdr sidebar](herdr/preview.png)

## Install

Use Node.js 22.20 or later for the `npx skills` installer. The shared CLI runs on Node.js 22.19 or later. Node must be on the PATH used by the agent and Herdr. The Herdr mod launches the CLI through a POSIX shell and has been verified on macOS.

Install the skill globally for your agent.

```sh
# Codex
npx skills add geshido/agent-discussions --skill discussions --global --agent codex

# Pi
npx skills add geshido/agent-discussions --skill discussions --global --agent pi
```

To update the installed skill and its bundled CLI scripts, run the following command.

```sh
npx skills update --global discussions
```

Use a repository checkout or release archive to install or update the optional Herdr mod and Pi extension.

- **Codex** discovers the skill in a new session. To open Codex forks from Herdr, put `codex` on PATH. The mod uses Codex App Server to create or locate a fork and opens it in a pane.
- **Herdr** needs the mod and four blocks in a personal copy of your layout. Follow the [layout guide](docs/herdr-layout.md). Tested with Herdr App 0.1.21.
- **Pi** uses the same skill and store. Install the [Pi extension](extensions/pi-discussions/README.md) to add its commands, panel and session handling. The Codex and Herdr workflow for Codex topics requires no Pi installation.

Herdr and the Pi extension read the skill from `~/.agents/skills/discussions` by default. For a different location, set the absolute `DISCUSSIONS_SKILL_DIR` in their environment. On a remote Herdr pane, install the skill and runtime on the remote machine.

## Try it with sample discussions

```sh
demo="$(mktemp -d)"
node examples/demo/seed.cjs "$demo"
```

Open a Herdr terminal in the printed directory. Open a topic to read its messages and source links. Pick a status to move it, or use the Archive filter to [view past topics](docs/archive.png). The demo uses made-up session IDs. To try `Open session`, start observation from an actual saved Codex or Pi session.

![A topic with two source links and its messages](docs/topic.png)

See the [skill](skills/discussions/SKILL.md) and [state contract](skills/discussions/references/state.md) for importing data from your own source. The skill and mod use `./discussions/<object-slug>/` in the active working directory. A source integration provides access to comments and decides when to stop watching.

## Check the package

```sh
node --test skills/discussions/scripts/discussion-state.test.cjs
herdr-app check herdr/mods/discussions
```
