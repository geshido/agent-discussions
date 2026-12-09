import type { TopicData } from "./model.ts";
import { byteText, jsonBytes } from "./text.ts";

export const MAX_OUTPUT_BYTES = 24 * 1024;
export function topicMetadata(topic: TopicData, summaryOffset = 0, summaryChars = 800) {
  const chunk = byteText(topic.summary, summaryOffset, summaryChars, 4000);
  return {
    id: topic.id, ...(topic.objectKey ? { objectKey: topic.objectKey } : {}), title: topic.title, summary: chunk.value, summaryOffset,
    summaryLength: topic.summary.length, nextSummaryOffset: chunk.nextOffset,
    status: topic.status, archived: topic.archived ?? false, unread: topic.unread, revision: topic.revision, updatedAt: topic.updatedAt,
    sourceCount: topic.sources.length, sessionCount: topic.sessions.length,
  };
}
interface TextCursor { path: (string | number)[]; length: number; nextOffset: number }
/** All source/session metadata fields remain readable through section:text, not raw file access. */
function preview(value: any, path: (string | number)[], cursors: TextCursor[]): any {
  if (typeof value === "string") {
    const part = byteText(value, 0, 2000, 1000);
    if (part.nextOffset !== null) cursors.push({ path, length: value.length, nextOffset: part.nextOffset });
    return part.value;
  }
  if (Array.isArray(value)) return value.map((item, index) => preview(item, [...path, index], cursors));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, preview(item, [...path, key], cursors)]));
  return value;
}
export function bytePage<T>(rows: T[], offset = 0, limit = 10, envelope: (page: any) => any = (page) => page) {
  const page: { items: T[]; total: number; nextOffset: number | null } = { items: [], total: rows.length, nextOffset: null };
  for (const row of rows.slice(offset, offset + limit)) {
    const candidate = { items: [...page.items, row], total: rows.length, nextOffset: offset + page.items.length + 1 < rows.length ? offset + page.items.length + 1 : null };
    if (jsonBytes(envelope(candidate)) > MAX_OUTPUT_BYTES) break;
    Object.assign(page, candidate);
  }
  if (!page.items.length && offset < rows.length) throw new Error("Одна запись не помещается в bounded JSON projection");
  return page;
}
export function readTopicOutput(topic: TopicData, args: any): any {
  const section = args.section ?? "messages";
  const metadata = { ...topicMetadata(topic, args.summaryOffset ?? 0, args.summaryChars ?? 800), requestedId: args.id, section };
  if (section === "text") {
    if (!args.textPath?.length) throw new Error("section:text требует textPath, например [\"summary\"]");
    let value: any = topic;
    for (const key of args.textPath) {
      if (value === null || typeof value !== "object" || !Object.hasOwn(value, key)) throw new Error("Текстовое поле не найдено");
      value = value[key];
    }
    if (typeof value !== "string") throw new Error("textPath должен указывать на строку темы");
    const offset = args.textOffset ?? 0, chunk = byteText(value, offset, args.textChars ?? 800, 8000);
    return { ...metadata, text: { path: args.textPath, offset, value: chunk.value, length: value.length, nextOffset: chunk.nextOffset } };
  }
  let rows: any[];
  if (section === "messages") {
    rows = topic.sources.flatMap((source, sourceIndex) => {
      if (args.externalKey && args.externalKey !== source.externalKey) return [];
      return source.messages.flatMap((message, messageIndex) => {
        if (args.messageId && args.messageId !== message.id) return [];
        const cursors: TextCursor[] = [], { body, ...fields } = message;
        const projected = preview(fields, ["sources", sourceIndex, "messages", messageIndex], cursors);
        const offset = Math.min(args.bodyOffset ?? 0, body.length), chunk = byteText(body, offset, args.bodyChars ?? 800, 4000);
        return [{ ...projected, sourceIndex, messageIndex, externalKey: preview(source.externalKey, ["sources", sourceIndex, "externalKey"], cursors), body: chunk.value, bodyOffset: offset, bodyLength: body.length, nextBodyOffset: chunk.nextOffset, textCursors: cursors }];
      });
    });
  } else {
    const values = section === "sources" ? topic.sources.map(({ messages, ...source }) => ({ ...source, messageCount: messages.length })) : section === "sessions" ? topic.sessions : topic.suggestions;
    rows = values.map((value, index) => {
      const cursors: TextCursor[] = [];
      return { ...preview(value, [section, index], cursors), index, textCursors: cursors };
    });
  }
  return { ...metadata, page: bytePage(rows, args.offset, args.limit, (page) => ({ ...metadata, page })) };
}
