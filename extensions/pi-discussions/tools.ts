import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { Id, Status, SourceInput, MessageInput, type TopicData } from "./skill-runtime.ts";
import { readWatch, sessionPath, updateWatch, type WatchState } from "./watch-state.ts";
import type { DiscussionStore } from "./store.ts";
import { bytePage, MAX_OUTPUT_BYTES, readTopicOutput, topicMetadata } from "./tool-output.ts";

const object = (fields: Record<string, any>) => Type.Object(fields, { additionalProperties: false });
const page = { offset: Type.Optional(Type.Integer({ minimum: 0 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })) };
const compact = (topic: TopicData) => topicMetadata(topic);
export function registerDiscussionTools(pi: ExtensionAPI, storeFor: (ctx: ExtensionContext) => DiscussionStore): void {
  const register = (name: string, description: string, parameters: any, mutation: boolean, run: (store: DiscussionStore, args: any, ctx: ExtensionContext) => Promise<any>) => {
    pi.registerTool({
      name, label: name, description: `${description} JSON, максимум 24 KiB; страницы limit<=20.`, parameters,
      annotations: { readOnlyHint: !mutation, destructiveHint: name === "discussions_merge", idempotentHint: !mutation || name === "discussions_ingest", openWorldHint: false },
      promptGuidelines: ["Tools discussions_* собирают и изменяют локальные темы. Они не открывают сессии и не разрешают правки кода или публикацию ответов. discussions_merge требует явного поручения пользователя; confirmed=true не заменяет его."],
      async execute(_id, args, _signal, _update, ctx) {
        if (!Value.Check(parameters, args)) throw new Error("Неверные параметры операции");
        const result = await run(storeFor(ctx), args, ctx);
        const json = JSON.stringify(result);
        if (Buffer.byteLength(json) > MAX_OUTPUT_BYTES) throw new Error("Нарушен лимит bounded JSON projection");
        return { content: [{ type: "text", text: json }], details: result };
      },
    });
  };
  const objectKey = Type.String({ minLength: 1, maxLength: 2048 });
  const saveWatch = object({
    objectKey,
    slug: Type.Optional(Type.String({ pattern: "^[a-z0-9][a-z0-9._-]{0,99}$" })),
    action: Type.Union([Type.Literal("start"), Type.Literal("save"), Type.Literal("stop")]),
    checkpoint: Type.Optional(object({
      watchId: Type.Optional(Type.String()), stopAt: Type.Optional(Type.String()),
      baseline: Type.Optional(Type.Any()), processedEventIds: Type.Optional(Type.Array(Type.String())),
    })),
  });
  const watchInfo = (cwd: string, state?: WatchState) => !state ? null : ({
    file: sessionPath(cwd, state.slug), objectKey: state.objectKey, slug: state.slug,
    active: state.active, owner: state.owner,
    ...(state.checkpoint.watchId ? { watchId: state.checkpoint.watchId } : {}),
    ...(state.checkpoint.stopAt ? { stopAt: state.checkpoint.stopAt } : {}),
  });
  register("discussions_watch_read", "Путь к session.json, основная сессия и состояние наблюдения за объектом.", object({ objectKey }), false,
    async (store, a) => watchInfo(store.cwd, await readWatch(store.cwd, a.objectKey)));
  register("discussions_watch", "Создать, сохранить прогресс или остановить наблюдение из основной сессии Pi. Baseline записывается в session.json объекта.", saveWatch, true,
    async (store, a, ctx) => {
      const sessionId = ctx.sessionManager.getHeader()?.id;
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (!sessionId || !sessionFile) throw new Error("Сохраните основную сессию Pi перед запуском наблюдения");
      if (a.action === "start" && await store.binding(sessionFile, sessionId)) throw new Error("Запускайте наблюдение из основной сессии Pi");
      const state = await updateWatch(store.cwd, a.objectKey, { harness: "pi", sessionId, sessionFile }, a.action, a);
      return watchInfo(store.cwd, state);
    });
  register("discussions_list", "Темы cwd. archived=true — только архив, archived=false — только вне архива, без archived — оба списка.", object({ ...page, objectKey: Type.Optional(objectKey), status: Type.Optional(Type.Unsafe(Status)), archived: Type.Optional(Type.Boolean()), unread: Type.Optional(Type.Boolean()), externalKey: Type.Optional(Type.String({ maxLength: 2048 })) }), false,
    async (store, a) => bytePage((await store.all()).filter((t) =>
      (!a.objectKey || a.objectKey === t.objectKey) && (!a.status || a.status === t.status) && (a.archived === undefined || a.archived === !!t.archived)
      && (a.unread === undefined || a.unread === t.unread) && (!a.externalKey || t.sources.some((s) => s.externalKey === a.externalKey))).map(compact), a.offset, a.limit));
  register("discussions_read", "Тема/alias: bounded metadata и byte-bounded страницы. summaryOffset/summaryChars/nextSummaryOffset и bodyOffset/bodyChars/nextBodyOffset читают поля без потерь. textCursors указывают остаток метаданных: section:text + textPath/textOffset/textChars. nextOffset страницы учитывает реальную byte capacity.", object({
    id: Type.Unsafe(Id), ...page,
    externalKey: Type.Optional(Type.String({ maxLength: 2048 })), messageId: Type.Optional(Type.String({ maxLength: 256 })),
    bodyOffset: Type.Optional(Type.Integer({ minimum: 0 })), bodyChars: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000 })),
    summaryOffset: Type.Optional(Type.Integer({ minimum: 0 })), summaryChars: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000 })),
    textPath: Type.Optional(Type.Array(Type.Union([Type.String({ maxLength: 128 }), Type.Integer({ minimum: 0 })]), { minItems: 1, maxItems: 6 })),
    textOffset: Type.Optional(Type.Integer({ minimum: 0 })), textChars: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000 })),
    section: Type.Optional(Type.Union([Type.Literal("messages"), Type.Literal("sources"), Type.Literal("sessions"), Type.Literal("suggestions"), Type.Literal("text")]))
  }), false, async (store, a) => readTopicOutput(await store.read(a.id), a));
  register("discussions_create", "Создать локальную тему без запуска агента.", object({ objectKey: Type.Optional(objectKey), title: Type.String({ minLength: 1, maxLength: 500 }), summary: Type.Optional(Type.String({ maxLength: 12000 })) }), true,
    async (s, a) => compact(await s.create(a.title, a.summary, a.objectKey)));
  register("discussions_ingest", "Идемпотентно обновить источник по externalKey и сообщения по ID. Human incoming changes помечают unread и переоткрывают done. Собственные/служебные события и resolve этого не делают.", object({ objectKey: Type.Optional(objectKey), source: Type.Unsafe(SourceInput), messages: Type.Array(Type.Unsafe(MessageInput), { maxItems: 200 }), topicId: Type.Optional(Type.Unsafe(Id)), title: Type.Optional(Type.String({ maxLength: 500 })), summary: Type.Optional(Type.String({ maxLength: 12000 })) }), true,
    async (s, a) => compact(await s.ingest(a.source, a.messages, a)));
  register("discussions_update", "Изменить title/summary/status. По поручению пользователя archived=true переносит тему в архив, false возвращает в список. История и тред PR сохраняются.", object({ id: Type.Unsafe(Id), title: Type.Optional(Type.String({ maxLength: 500 })), summary: Type.Optional(Type.String({ maxLength: 12000 })), status: Type.Optional(Type.Unsafe(Status)), archived: Type.Optional(Type.Boolean()) }), true,
    async (s, { id, ...patch }) => compact(await s.update(id, patch)));
  register("discussions_mark_read", "Отметить текущие входящие прочитанными без изменения статуса.", object({ id: Type.Unsafe(Id) }), true, async (s, a) => compact(await s.markRead(a.id)));
  register("discussions_link", "Привязать источник к существующей теме без дублей; чужой owner требует явного merge.", object({ id: Type.Unsafe(Id), objectKey: Type.Optional(objectKey), source: Type.Unsafe(SourceInput) }), true,
    async (s, a) => compact(await s.ingest(a.source, [], { topicId: a.id, objectKey: a.objectKey })));
  register("discussions_suggest_merge", "Только предложить объединение с причиной; истории не меняются.", object({ id: Type.Unsafe(Id), candidateId: Type.Unsafe(Id), reason: Type.String({ minLength: 1, maxLength: 2000 }) }), true,
    async (s, a) => compact(await s.suggest(a.id, a.candidateId, a.reason)));
  register("discussions_merge", "Только по явному поручению пользователя: объединить sourceId в targetId, сохранив источники, сообщения и сессии. При нескольких сессиях укажите primarySessionFile. Старый ID остаётся alias.", object({ targetId: Type.Unsafe(Id), sourceId: Type.Unsafe(Id), confirmed: Type.Literal(true), userInstruction: Type.String({ minLength: 1, maxLength: 2000 }), primarySessionFile: Type.Optional(Type.String({ maxLength: 4096 })) }), true,
    async (s, a) => compact(await s.merge(a.targetId, a.sourceId, a.primarySessionFile, a.confirmed)));
}
