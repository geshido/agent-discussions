import { DiscussionStore } from "./store.mts";
import { assertObjectKey, readWatch, sessionPath, updateWatch, watchedObjects } from "./watch-state.mts";
import { checkSchema, Status, type TopicData } from "./model.mts";

export async function discussionCommand(cwd: string, action: string, args: any) {
  const store = new DiscussionStore(cwd);
  if (action === "catalog") {
    const states = await watchedObjects(store.cwd);
    const topics = await store.all();
    return [...states.values()].map(({ objectKey, slug, owner }) => ({
      objectKey, slug, harness: owner.harness,
      topics: topics.filter((topic) => topic.objectKey === objectKey)
        .map(({ id, title, status, archived, unread, updatedAt }) => ({ id, title, status, archived: !!archived, unread, updatedAt })),
    }));
  }
  const objectKey = args.objectKey;
  assertObjectKey(objectKey);
  const view = (state: Awaited<ReturnType<typeof readWatch>>) =>
    state ? { file: sessionPath(store.cwd, state.slug), state } : { file: null, state: null };
  const belongs = (topic: TopicData) => topic.objectKey === objectKey;
  const scopedTopic = async (id: string) => {
    const topic = await store.read(id);
    if (!belongs(topic)) throw new Error("Topic belongs to another observation object");
    return topic;
  };
  if (action === "session") return view(await readWatch(store.cwd, objectKey));
  if (action === "start" || action === "save" || action === "stop") {
    return view(await updateWatch(store.cwd, objectKey, { harness: "codex", sessionId: args.sessionId }, action, args));
  }
  if (action === "list") {
    return (await store.all()).filter(belongs).map(({ id, title, status, archived, sources, codexThreadIds }) =>
      ({ id, title, status, archived, codexThreadIds, sources: sources.map(({ messages, ...source }) => source) }));
  }
  if (action === "read") return scopedTopic(args.id);
  if (action === "mark-read") {
    const topic = await scopedTopic(args.id);
    return store.markRead(topic.id);
  }
  if (action === "desktop-open") {
    const { desktopTarget } = await import("./desktop-open.mts");
    return desktopTarget(store, objectKey, args.id);
  }
  if (action === "create") return store.create(args.title, args.summary, objectKey);
  if (action === "ingest") {
    return store.ingest(args.source, args.messages, { objectKey, topicId: args.topicId, title: args.title, summary: args.summary });
  }
  if (action === "bind") {
    await scopedTopic(args.id);
    return store.bindCodex(args.id, args.threadId);
  }
  if (action === "status") {
    await scopedTopic(args.id);
    if (args.status !== undefined) checkSchema(Status, args.status);
    if (args.archived !== undefined && typeof args.archived !== "boolean") throw new Error("Invalid archived value");
    return store.update(args.id, {
      ...(args.status === undefined ? {} : { status: args.status }),
      ...(args.archived === undefined ? {} : { archived: args.archived }),
    });
  }
  throw new Error("Usage: discussion-state.cjs session|start|save|stop|list|read|create|ingest|bind|status|catalog|mark-read|desktop-open (JSON on stdin or as an argument)");
}
