# Discussion state

State lives under the directory where the base agent session started. Preserve the state directory when handing over an existing observation.

```text
discussions/
  <object-slug>/
    session.json
    open/<topic_id>.json
    deferred/<topic_id>.json
    done/<topic_id>.json
    archived/<topic_id>.json
```

Choose the slug when first registering the object. Slugs start with a lowercase ASCII letter or digit and may contain lowercase letters, digits, hyphens, periods or underscores. The stable `objectKey` identifies the observed object at its source, for example `github:example/parcel-api/pr/42` or `chat:channel:warehouse`. A repeated start in the same directory finds the object by its key and reuses the saved slug. Two objects need different slugs.

`session.json` holds `objectKey`, `slug`, `cwd`, the base session as `owner`, `active` and `checkpoint`. The checkpoint can include `watchId`, `stopAt`, the source's `baseline` and `processedEventIds`. Keep source-specific details in the baseline. The state remains available after `stop`. Reuse the working directory when handing over to a new session.

Moving a topic preserves its ID, title, sources, messages and bindings. Archive preserves the previous status for restoration. The topic's status and a source's resolved flag are independent. A new incoming human message reopens a done topic. A topic from a legacy `.pi/discussions/` directory can be migrated by importing it with its existing external key and new `objectKey`. Manual Pi topics without an object remain accessible by ID.

## Pi tools

- `discussions_watch_read({objectKey})` returns the owner and file path. Read `session.json` directly for the full checkpoint.
- `discussions_watch({action,objectKey,slug?,checkpoint?})` starts, saves or stops a watch. Specify the slug for the first start. Pi supplies the base session from its current context.
- `discussions_ingest({objectKey,source,messages,topicId?,title?})` imports external messages. `discussions_list({objectKey})` lists topics. Use the returned cursors for pagination. Use `discussions_update` or the Pi panel to change topic status.

## CLI for Codex and Herdr

Install the whole skill at `~/.agents/skills/discussions`. To use another location, give Herdr and Pi an absolute `DISCUSSIONS_SKILL_DIR`. The CLI uses Node.js built-ins. Node.js 22.19+ must be on PATH on the machine with the working directory. Install `codex` on PATH for Codex forks, or the Pi extension for Pi forks.

Run `node <skill directory>/scripts/discussion-state.cjs <command>` from the directory specified in `SKILL.md`. The CLI uses `process.cwd()`, so set the shell tool's working directory explicitly. Pass a single JSON object on stdin or as the next argument. Include `objectKey` for commands other than `catalog`, which accepts an empty object.

| Command | Other fields | Result |
| --- | --- | --- |
| `catalog` | | Observed objects and topic summaries for Herdr |
| `session` | | File path and full watch state |
| `start`, `save`, `stop` | `sessionId`, `slug?`, `checkpoint?` | Saved base session and checkpoint |
| `list` | | Topics with sources and chat IDs |
| `read` | `id` | Full topic |
| `mark-read` | `id` | Topic marked read |
| `create` | `title`, `summary?` | New topic without an external source |
| `ingest` | `source`, `messages`, `topicId?`, `title?`, `summary?` | Imported or updated topic |
| `bind` | `id`, `threadId` | Confirmed Codex chat binding |
| `status` | `id`, `status?`, `archived?` | Updated status or archive state |
| `desktop-open` | `id` | Existing or newly forked session and its launch command for Herdr |

## Import messages and links

A `source` has a stable `externalKey`, a `kind` and optional `url`, `resolved` and `lifecycle`. Each message has `id`, `body`, `author` (`human`, `self` or `service`) and `incoming`. Set `incoming: true` for human messages from other people. Keep message text and attribution stable across polls. Import up to 200 messages per call, with at most 12,000 characters in each body.

The first import assigns a topic ID. Pass it as `topicId` to group another thread into the topic. Suggest a merge if the source is already associated with another topic. To update the source's state, import it with `messages: []`.

Save verified HTTP(S) links in `source.url`. A topic can have several sources with their own links. A merge keeps those sources, and the Herdr topic dialog shows each distinct URL once. To add a link by itself, import it against its `topicId` with `messages: []`, or use `discussions_link` in Pi. For links without a separate thread, use `kind: "link"` and an external key unique to the observed object.
