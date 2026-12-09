import { isAbsolute, normalize } from "node:path";

type Schema = {
  type?: "object" | "array" | "string" | "integer" | "boolean";
  const?: string | number | boolean;
  anyOf?: Schema[];
  items?: Schema;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: false;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  maxItems?: number;
};

const obj = (properties: Record<string, Schema>, optional: string[] = []): Schema => ({
  type: "object", properties, additionalProperties: false,
  required: Object.keys(properties).filter((key) => !optional.includes(key)),
});
const text = (maxLength: number, minLength = 0): Schema => ({ type: "string", minLength, maxLength });
const integer = (minimum: number): Schema => ({ type: "integer", minimum });
const boolean: Schema = { type: "boolean" };
const oneOf = (...values: string[]): Schema => ({ anyOf: values.map((value) => ({ const: value })) });
const array = (items: Schema, maxItems: number): Schema => ({ type: "array", items, maxItems });

export const ID_PATTERN = "^d_[a-zA-Z0-9_-]{1,80}$";
export const Id: Schema = { type: "string", pattern: ID_PATTERN };
export const Status = oneOf("open", "deferred", "done");
export const MessageInput = obj({
  id: text(256, 1), body: text(12000), author: oneOf("human", "self", "service"), incoming: boolean,
});
const sourceFields = {
  externalKey: text(2048, 1), kind: text(128, 1), url: text(4096), resolved: boolean, lifecycle: text(256),
};
const optionalSourceFields = ["url", "resolved", "lifecycle"];
export const SourceInput = obj(sourceFields, optionalSourceFields);
const SourceSchema = obj({ ...sourceFields, messages: array(MessageInput, 5000) }, optionalSourceFields);
const Launch = obj({
  state: oneOf("starting", "uncertain", "running"), backend: oneOf("rex", "herdr", "herdr-app"), token: text(100),
  session: text(256), pane: text(256), agent: text(256), pid: integer(1), registeredAt: integer(0),
}, ["session", "pane", "agent", "pid", "registeredAt"]);
const BindingSchema = obj({
  sessionFile: text(4096, 1), sessionId: text(256, 1), role: oneOf("primary", "related"), launch: Launch,
}, ["launch"]);
const TopicSchema = obj({
  version: { const: 1 }, id: Id, redirectTo: Id, title: text(500), summary: text(12000), status: Status,
  archived: boolean, unread: boolean, revision: integer(1), createdAt: integer(0), updatedAt: integer(0),
  sources: array(SourceSchema, 1000),
  inbox: array(obj({
    token: text(100), externalKey: text(2048), messageId: text(256), body: text(12000),
    receivedAt: integer(0), read: { const: true },
  }, ["read"]), 10000),
  objectKey: text(2048, 1), codexThreadIds: array(text(256, 1), 100), sessions: array(BindingSchema, 100),
  suggestions: array(obj({ topicId: Id, reason: text(2000) }), 1000),
}, ["redirectTo", "archived", "objectKey", "codexThreadIds"]);

// This is the subset of JSON Schema used by discussions files and import inputs.
function matches(schema: Schema, value: unknown): boolean {
  if (schema.anyOf) return schema.anyOf.some((item) => matches(item, value));
  if (schema.const !== undefined) return value === schema.const;
  switch (schema.type) {
    case "string": {
      if (typeof value !== "string") return false;
      const length = /^[\x00-\x7f]*$/.test(value) ? value.length : [...value].length;
      return length >= (schema.minLength ?? 0) && length <= (schema.maxLength ?? Infinity)
        && (!schema.pattern || new RegExp(schema.pattern).test(value));
    }
    case "integer": return typeof value === "number" && Number.isInteger(value) && value >= schema.minimum!;
    case "boolean": return typeof value === "boolean";
    case "array": return Array.isArray(value) && value.length <= schema.maxItems! && value.every((item) => matches(schema.items!, item));
    case "object": {
      if (!value || typeof value !== "object" || Array.isArray(value)) return false;
      const fields = value as Record<string, unknown>;
      return schema.required!.every((key) => Object.hasOwn(fields, key) && fields[key] !== undefined)
        && Object.entries(fields).every(([key, item]) => Object.hasOwn(schema.properties!, key)
          && (item === undefined || matches(schema.properties![key], item)));
    }
    default: return false;
  }
}

// Explicit projections keep application types independent of schema builder inference.
export interface TopicData {
  version: 1; id: string; redirectTo?: string; title: string; summary: string; status: "open" | "deferred" | "done";
  archived?: boolean; unread: boolean; revision: number; createdAt: number; updatedAt: number;
  sources: Array<{ externalKey: string; kind: string; url?: string; resolved?: boolean; lifecycle?: string; messages: MessageData[] }>;
  inbox: Array<{ token: string; externalKey: string; messageId: string; body: string; receivedAt: number; read?: true }>;
  objectKey?: string;
  codexThreadIds?: string[];
  sessions: BindingData[]; suggestions: Array<{ topicId: string; reason: string }>;
}
export interface MessageData { id: string; body: string; author: "human" | "self" | "service"; incoming: boolean }
export interface SourceData { externalKey: string; kind: string; url?: string; resolved?: boolean; lifecycle?: string }
export interface BindingData {
  sessionFile: string; sessionId: string; role: "primary" | "related";
  launch?: { state: "starting" | "uncertain" | "running"; backend: "rex" | "herdr" | "herdr-app"; token: string; session?: string; pane?: string; agent?: string; pid?: number; registeredAt?: number };
}
export function assertId(id: string): void {
  if (typeof id !== "string" || !new RegExp(ID_PATTERN).test(id)) throw new Error("Некорректный ID темы");
}
export function validateTopic(data: unknown, expected?: string): asserts data is TopicData {
  if (!matches(TopicSchema, data)) throw new Error("Повреждённая тема или несовместимая version/schema; файл не изменён");
  const topic = data as TopicData;
  if (expected && topic.id !== expected) throw new Error("ID внутри файла не совпадает с именем");
  if (new Set(topic.sources.map((s) => s.externalKey)).size !== topic.sources.length) throw new Error("Дубли externalKey в теме");
  for (const source of topic.sources) if (new Set(source.messages.map((m) => m.id)).size !== source.messages.length) throw new Error("Дубли message ID в источнике");
  if (new Set(topic.inbox.map((e) => e.token)).size !== topic.inbox.length) throw new Error("Дубли inbox token");
  if (topic.sessions.filter((s) => s.role === "primary").length > 1) throw new Error("Несколько основных сессий");
  if (new Set(topic.sessions.map((s) => s.sessionFile)).size !== topic.sessions.length) throw new Error("Дубли sessionFile");
  for (const binding of topic.sessions) {
    if (!isAbsolute(binding.sessionFile) || normalize(binding.sessionFile) !== binding.sessionFile || binding.sessionFile.includes("\0")) throw new Error("Некорректный абсолютный sessionFile");
    if (binding.launch?.state === "running" && !binding.launch.pid) throw new Error("Running binding без зарегистрированного PID");
  }
  if (topic.redirectTo && (topic.sources.length || topic.inbox.length || topic.sessions.length || topic.suggestions.length || topic.codexThreadIds?.length)) throw new Error("Alias содержит payload вместо canonical темы");
}
export function checkSchema(schema: Schema, value: unknown): void {
  if (!matches(schema, value)) throw new Error("Неверные параметры операции");
}
