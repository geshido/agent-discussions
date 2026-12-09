import { constants, realpathSync, watch, type FSWatcher } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, unlink } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { serialize } from "./queue.mts";
import { assertId, checkSchema, MessageInput, SourceInput, validateTopic, type TopicData, type MessageData, type SourceData, type BindingData } from "./model.mts";
import { assertObjectKey, BUCKETS, objectDirectory, objectRoot, topicBucket, watchedObjects, type WatchState } from "./watch-state.mts";
import { STORE_ERROR_ID, type DiscussionMessagePreview, type DiscussionSource, type DiscussionSummary } from "./presentation.mts";

export const MAX_FILE_BYTES = 4 * 1024 * 1024;
const missing = (error: any) => error?.code === "ENOENT";

function flagRead(inbox: TopicData["inbox"]): void {
  for (const event of inbox) event.read = true;
}
export class DiscussionStore implements DiscussionSource {
  readonly root: string;
  readonly cwd: string;
  private readonly report: (error: string) => void;
  private cache: TopicData[] = [];
  private files = new Map<string, string>();
  private objects = new Map<string, WatchState>();
  private listeners = new Set<() => void>();
  private error?: string;
  private watcher?: FSWatcher;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private closed = true;
  private generation = 0;

  constructor(cwd: string, report: (error: string) => void = () => {}) {
    this.report = report;
    // Use the same key for aliases of the working directory.
    this.cwd = realpathSync(resolve(cwd));
    this.root = join(this.cwd, ".pi", "discussions");
  }
  subscribe(changed: () => void): () => void { this.listeners.add(changed); return () => this.listeners.delete(changed); }
  private changed(): void { for (const listener of this.listeners) listener(); }
  list(): DiscussionSummary[] {
    if (this.error) return [{ id: STORE_ERROR_ID, title: "Ошибка хранилища тем", summary: this.error, status: "open", unread: true }];
    return this.cache.filter((t) => !t.redirectTo).map((t) => ({
      id: t.id, title: t.title, summary: t.summary, status: t.status, unread: t.unread, archived: t.archived,
      sourceState: t.sources.map((s) => [s.lifecycle, s.resolved === undefined ? undefined : s.resolved ? "resolved" : "unresolved"].filter(Boolean).join(" · ")).filter(Boolean).join("; "),
    }));
  }

  messages(id: string): readonly DiscussionMessagePreview[] {
    if (this.error) return [];
    const topic = this.cache.find((t) => t.id === id && !t.redirectTo);
    if (!topic) return [];
    const unread = new Set<string>();
    const key = (source: string, message: string) => JSON.stringify([source, message]);
    if (topic.unread) {
      for (const event of topic.inbox) if (!event.read) unread.add(key(event.externalKey, event.messageId));
    }
    // Render the current text once per source message; inbox history only supplies unread markers.
    return topic.sources.flatMap((source) => source.messages.map((message) => ({
      body: message.body, unread: unread.has(key(source.externalKey, message.id)),
    })));
  }

  /** Never create a directory on read/start. Reject symlinked store ancestors. */
  private async directory(create = false): Promise<boolean> {
    for (const path of [join(this.cwd, ".pi"), this.root]) {
      let stat;
      try { stat = await lstat(path); }
      catch (error) {
        if (!missing(error)) throw error;
        if (!create) return false;
        try { await mkdir(path, { mode: 0o700 }); } catch (e: any) { if (e.code !== "EEXIST") throw e; }
        stat = await lstat(path);
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Каталог тем/его родитель не должен быть symlink или файлом");
    }
    await this.ignoreGuard(create);
    return true;
  }
  private async ignoreGuard(create: boolean): Promise<void> {
    const path = join(this.root, ".gitignore");
    let stat;
    try { stat = await lstat(path); }
    catch (error) {
      if (!missing(error)) throw error;
      if (!create) return;
      // Owned runtime guard only. Exclusive creation never replaces a user's existing guard.
      try {
        const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try { await file.writeFile("*\n"); await file.sync(); } finally { await file.close(); }
      } catch (error: any) { if (error.code !== "EEXIST") throw error; }
      stat = await lstat(path);
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 4096) throw new Error("Небезопасный .gitignore guard в store; игнор не подтверждён");
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const current = await file.stat();
      if (current.ino !== stat.ino || current.dev !== stat.dev || current.nlink !== 1) throw new Error(".gitignore guard заменён во время проверки");
      const content = await file.readFile("utf8");
      if (content !== "*\n" && content !== "*") throw new Error("Несовместимый .gitignore guard в store; файл не изменён, игнор не подтверждён");
    } finally { await file.close(); }
  }
  private async readFile(file: string, id: string): Promise<TopicData> {
    assertId(id);
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > MAX_FILE_BYTES) throw new Error(`Небезопасный или слишком большой файл темы ${id}`);
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const now = await handle.stat();
      if (now.ino !== stat.ino || now.dev !== stat.dev || !now.isFile() || now.nlink !== 1 || now.size > MAX_FILE_BYTES) throw new Error("Файл темы изменился во время чтения");
      const data = JSON.parse(await handle.readFile("utf8"));
      validateTopic(data, id);
      return data;
    } finally { await handle.close(); }
  }
  private async paths(): Promise<Map<string, string>> {
    const paths = new Map<string, string>();
    const scan = async (directory: string) => {
      for (const entry of (await readdir(directory)).sort()) {
        if (!entry.endsWith(".json")) continue;
        const id = entry.slice(0, -5);
        assertId(id);
        if (paths.has(id)) throw new Error("ID темы повторяется в хранилище");
        paths.set(id, join(directory, entry));
      }
    };
    if (await this.directory()) await scan(this.root);
    this.objects = await watchedObjects(this.cwd);
    for (const { slug } of this.objects.values()) {
      for (const bucket of BUCKETS) {
        const directory = join(objectRoot(this.cwd), slug, bucket);
        if (await objectDirectory(directory)) await scan(directory);
      }
    }
    return paths;
  }
  private topicPath(topic: TopicData): string {
    if (!topic.objectKey) return join(this.root, `${topic.id}.json`);
    const object = this.objects.get(topic.objectKey);
    if (!object) throw new Error("Observation object is not registered in this directory");
    return join(objectRoot(this.cwd), object.slug, topicBucket(topic), `${topic.id}.json`);
  }
  private async load(): Promise<TopicData[]> {
    this.files = await this.paths();
    const topics: TopicData[] = [];
    for (const [id, file] of this.files) {
      const topic = await this.readFile(file, id);
      const expected = this.topicPath(topic);
      // A process interrupted between writing the new status and moving the file
      // leaves a readable topic in the previous bucket. The next write moves it.
      if (dirname(file) !== this.root && dirname(dirname(file)) !== dirname(dirname(expected))) {
        throw new Error("Topic belongs to another observation directory");
      }
      topics.push(topic);
    }
    const canonical = topics.filter((t) => !t.redirectTo);
    const external = new Set<string>(), sessions = new Set<string>();
    for (const topic of canonical) {
      for (const source of topic.sources) {
        const key = JSON.stringify([topic.objectKey ?? null, source.externalKey]);
        if (external.has(key)) throw new Error("Один externalKey принадлежит нескольким темам");
        external.add(key);
      }
      for (const binding of topic.sessions) {
        if (sessions.has(binding.sessionFile)) throw new Error("Сессия привязана к нескольким темам");
        sessions.add(binding.sessionFile);
      }
    }
    for (const topic of topics) this.canonical(topics, topic.id);
    return topics;
  }
  private canonical(topics: TopicData[], id: string): TopicData {
    assertId(id);
    const seen = new Set<string>();
    let topic = topics.find((t) => t.id === id);
    while (topic?.redirectTo) {
      if (seen.has(topic.id)) throw new Error("Цикл alias темы");
      seen.add(topic.id);
      topic = topics.find((t) => t.id === topic!.redirectTo);
    }
    if (!topic) throw new Error(`Тема/alias не найдена: ${id}`);
    return topic;
  }
  async refresh(): Promise<void> {
    return serialize(this.cwd, async () => {
      try { await this.recoverJournal(); this.cache = await this.load(); this.error = undefined; this.changed(); }
      catch (error) { this.error = String((error as Error).message); this.changed(); throw error; }
    });
  }
  async all(): Promise<TopicData[]> { await this.refresh(); return structuredClone(this.cache.filter((t) => !t.redirectTo)); }
  async read(id: string): Promise<TopicData> { await this.refresh(); return structuredClone(this.canonical(this.cache, id)); }
  private async write(topic: TopicData): Promise<void> {
    validateTopic(topic);
    const previous = this.files.get(topic.id);
    const destination = this.topicPath(topic);
    const directory = dirname(destination);
    if (topic.objectKey) {
      if (!await objectDirectory(objectRoot(this.cwd)) || !await objectDirectory(dirname(directory))) {
        throw new Error("The observation directory disappeared");
      }
      await objectDirectory(directory, true);
    } else await this.directory(true);
    const file = previous ?? destination;
    const parentDir = dirname(file);
    const encoded = JSON.stringify(topic) + "\n";
    if (Buffer.byteLength(encoded) > MAX_FILE_BYTES) throw new Error("Тема превышает лимит 4 MiB; запись отменена");
    const verify = async () => {
      try { await this.readFile(file, topic.id); } catch (error) { if (!missing(error)) throw error; }
      if (file !== destination) {
        try {
          await lstat(destination);
          throw new Error("Файл темы уже существует в новом каталоге");
        } catch (error) { if (!missing(error)) throw error; }
      }
    };
    const parent = await realpath(parentDir), parentStat = await lstat(parentDir);
    const targetStat = await lstat(directory);
    if (!parentStat.isDirectory() || !targetStat.isDirectory()) throw new Error("Каталог тем заменён");
    await verify();
    const tmp = join(parentDir, `.tmp-${randomUUID()}`);
    const handle = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      await handle.writeFile(encoded); await handle.sync();
      const current = await lstat(parentDir), target = await lstat(directory);
      if (await realpath(parentDir) !== parent || current.ino !== parentStat.ino || current.dev !== parentStat.dev
        || target.ino !== targetStat.ino || target.dev !== targetStat.dev) throw new Error("Каталог тем заменён во время записи");
      await verify();
      await rename(tmp, file);
      // Keep one readable file throughout a move. Its JSON holds the authoritative status.
      if (file !== destination) await rename(file, destination);
      this.files.set(topic.id, destination);
    } finally { await handle.close(); await unlink(tmp).catch((e) => { if (!missing(e)) throw e; }); }
  }
  private async mutate<T>(fn: (topics: TopicData[], save: (topic: TopicData) => Promise<void>) => Promise<T>): Promise<T> {
    return serialize(this.cwd, async () => {
      try {
        await this.recoverJournal();
        const topics = await this.load();
        const result = await fn(topics, (topic) => this.write(topic));
        this.cache = await this.load(); this.error = undefined; this.changed();
        return structuredClone(result);
      } catch (error) { this.error = (error as Error).message; this.changed(); throw error; }
    });
  }
  private touch(topic: TopicData): void { topic.revision++; topic.updatedAt = Date.now(); }
  private fresh(title: string, summary: string): TopicData {
    return { version: 1, id: `d_${randomUUID()}`, title, summary, status: "open", unread: false, revision: 1, createdAt: Date.now(), updatedAt: Date.now(), sources: [], inbox: [], sessions: [], suggestions: [] };
  }
  async create(title: string, summary = "", objectKey?: string): Promise<TopicData> {
    return this.mutate(async (_topics, save) => {
      const topic = this.fresh(title, summary);
      if (objectKey !== undefined) { assertObjectKey(objectKey); topic.objectKey = objectKey; }
      await save(topic);
      return topic;
    });
  }
  async update(id: string, patch: Partial<Pick<TopicData, "title" | "summary" | "status" | "unread" | "archived">>): Promise<TopicData> {
    return this.mutate(async (topics, save) => { const topic = this.canonical(topics, id); Object.assign(topic, patch); this.touch(topic); await save(topic); return topic; });
  }
  async markRead(id: string): Promise<TopicData> {
    return this.mutate(async (topics, save) => {
      const topic = this.canonical(topics, id);
      if (topic.unread) {
        topic.unread = false;
        this.touch(topic);
        await save(topic);
      }
      return topic;
    });
  }
  async ingest(source: SourceData, messages: MessageData[], options: { topicId?: string; objectKey?: string; title?: string; summary?: string } = {}): Promise<TopicData> {
    checkSchema(SourceInput, source);
    for (const message of messages) checkSchema(MessageInput, message);
    if (messages.length > 200 || new Set(messages.map((m) => m.id)).size !== messages.length) throw new Error("Ingest: максимум 200 уникальных message ID за вызов");
    return this.mutate(async (topics, save) => {
      const requested = options.topicId ? this.canonical(topics, options.topicId) : undefined;
      const hasSource = (topic: TopicData) => !topic.redirectTo && topic.sources.some((sourceItem) => sourceItem.externalKey === source.externalKey);
      const matching = topics.filter(hasSource);
      const objectKey = options.objectKey ?? requested?.objectKey
        ?? (!requested && matching.length === 1 ? matching[0].objectKey : undefined);
      if (objectKey !== undefined) assertObjectKey(objectKey);
      if (requested?.objectKey && requested.objectKey !== objectKey) throw new Error("Topic belongs to another observation object");
      if (objectKey === undefined && options.objectKey === undefined && !requested && matching.length > 1) {
        throw new Error("Pass objectKey to select the observation containing this source");
      }
      const owner = matching.find((topic) => topic.objectKey === objectKey)
        ?? (objectKey !== undefined ? matching.find((topic) => !topic.objectKey) : undefined);
      if (owner && requested && owner.id !== requested.id) throw new Error("Источник уже привязан к другой теме; используйте явное объединение");
      const topic = owner ?? requested ?? this.fresh(options.title ?? source.externalKey.slice(0, 500), options.summary ?? "");
      const before = JSON.stringify(topic);
      if (objectKey !== undefined) topic.objectKey = objectKey;
      let target = topic.sources.find((sourceItem) => sourceItem.externalKey === source.externalKey);
      if (!target) { target = { ...source, messages: [] }; topic.sources.push(target); }
      else Object.assign(target, source);
      for (const message of messages) {
        const previous = target.messages.find((m) => m.id === message.id);
        if (previous && JSON.stringify(previous) === JSON.stringify(message)) continue;
        // Compare fields rather than timestamps/transport delivery metadata.
        if (previous && previous.body === message.body && previous.author === message.author && previous.incoming === message.incoming) continue;
        if (previous) Object.assign(previous, message); else target.messages.push({ ...message });
        if (message.author === "human" && message.incoming) {
          // A read topic may contain legacy entries without per-event markers.
          if (!topic.unread) flagRead(topic.inbox);
          topic.inbox.push({ token: randomUUID(), externalKey: source.externalKey, messageId: message.id, body: message.body, receivedAt: Date.now() });
          topic.unread = true;
          if (topic.status === "done") topic.status = "open";
        }
      }
      const changed = before !== JSON.stringify(topic) || !topics.includes(topic);
      const destination = this.topicPath(topic);
      if (changed) this.touch(topic);
      if (changed || this.files.get(topic.id) !== destination) await save(topic);
      return topic;
    });
  }
  async suggest(id: string, candidate: string, reason: string): Promise<TopicData> {
    return this.mutate(async (topics, save) => {
      const topic = this.canonical(topics, id), other = this.canonical(topics, candidate);
      if (topic.id === other.id) throw new Error("Нельзя предложить объединение темы с собой");
      const previous = topic.suggestions.find((s) => s.topicId === other.id);
      if (previous) previous.reason = reason; else topic.suggestions.push({ topicId: other.id, reason });
      this.touch(topic); await save(topic); return topic;
    });
  }
  async merge(targetId: string, sourceId: string, primarySessionFile: string | undefined, confirmed: boolean): Promise<TopicData> {
    if (confirmed !== true) throw new Error("Объединение требует явного поручения пользователя и confirmed=true");
    return this.mutate(async (topics, save) => {
      const target = this.canonical(topics, targetId), source = this.canonical(topics, sourceId);
      if (target.id === source.id) return target;
      const merged = structuredClone(target);
      if (target.unread !== source.unread) flagRead(target.unread ? source.inbox : merged.inbox);
      merged.sources.push(...source.sources); merged.inbox.push(...source.inbox);
      if (target.objectKey && source.objectKey && target.objectKey !== source.objectKey) {
        throw new Error("Topics belong to different observation objects");
      }
      if (!merged.objectKey && source.objectKey) merged.objectKey = source.objectKey;
      if (source.codexThreadIds?.length) {
        merged.codexThreadIds = [...new Set([...(merged.codexThreadIds ?? []), ...source.codexThreadIds])];
      }
      merged.sessions.push(...source.sessions);
      if (merged.sessions.length > 1 && !primarySessionFile) throw new Error("Укажите основную сессию объединённой темы");
      const primary = primarySessionFile ?? merged.sessions[0]?.sessionFile;
      if (primary && !merged.sessions.some((s) => s.sessionFile === primary)) throw new Error("Основная сессия не найдена");
      for (const binding of merged.sessions) binding.role = binding.sessionFile === primary ? "primary" : "related";
      merged.unread ||= source.unread;
      merged.suggestions.push(...source.suggestions.filter((s) => s.topicId !== target.id && !merged.suggestions.some((m) => m.topicId === s.topicId)));
      merged.suggestions = merged.suggestions.filter((s) => s.topicId !== source.id);
      this.touch(merged);
      const alias = { ...source, redirectTo: target.id, sources: [], inbox: [], sessions: [], suggestions: [] };
      delete alias.codexThreadIds;
      this.touch(alias);
      validateTopic(merged); validateTopic(alias);
      // Write canonical first, then alias; journal recovery finishes interrupted local merges.
      await this.commitMerge(merged, alias, save);
      return merged;
    });
  }
  private async commitMerge(target: TopicData, alias: TopicData, save: (t: TopicData) => Promise<void>): Promise<void> {
    // Two topic files cannot be renamed atomically together. Validate size before creating the
    // journal; readers replay a complete journal before checking cross-topic uniqueness.
    if (Buffer.byteLength(JSON.stringify(target)) + 1 > MAX_FILE_BYTES) throw new Error("Объединённая тема превышает 4 MiB");
    await this.writeJournal({ version: 1, target, alias });
    await save(target); await save(alias);
    await unlink(join(this.root, ".merge-journal"));
  }
  private async writeJournal(value: unknown): Promise<void> {
    const path = join(this.root, ".merge-journal");
    await this.directory(true);
    const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await handle.writeFile(JSON.stringify(value)); await handle.sync(); } finally { await handle.close(); }
  }
  private async recoverJournal(): Promise<void> {
    if (!await this.directory()) return;
    const path = join(this.root, ".merge-journal");
    let stat;
    try { stat = await lstat(path); } catch (e) { if (missing(e)) return; throw e; }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > MAX_FILE_BYTES * 2) throw new Error("Небезопасный merge journal");
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    let journal;
    try { journal = JSON.parse(await file.readFile("utf8")); } finally { await file.close(); }
    if (journal.version !== 1 || Object.keys(journal).sort().join() !== "alias,target,version") throw new Error("Повреждённый merge journal");
    validateTopic(journal.target); validateTopic(journal.alias);
    if (journal.target.redirectTo || journal.alias.redirectTo !== journal.target.id || journal.alias.id === journal.target.id) throw new Error("Некорректные aliases в merge journal");
    this.files = await this.paths();
    await this.write(journal.target); await this.write(journal.alias); await unlink(path);
  }
  async bindCodex(id: string, threadId: string): Promise<TopicData> {
    return this.mutate(async (topics, save) => {
      const topic = this.canonical(topics, id);
      if (topic.codexThreadIds?.includes(threadId)) return topic;
      if (topics.some((other) => other.id !== topic.id && other.codexThreadIds?.includes(threadId))) {
        throw new Error("Codex chat is already bound to another topic");
      }
      topic.codexThreadIds = [...(topic.codexThreadIds ?? []), threadId];
      this.touch(topic); await save(topic); return topic;
    });
  }
  async binding(file: string, id: string): Promise<{ topic: TopicData; binding: BindingData } | undefined> {
    const topics = await this.all();
    for (const topic of topics) {
      const binding = topic.sessions.find((s) => s.sessionFile === file && s.sessionId === id);
      if (binding) return { topic, binding };
    }
  }
  async bind(id: string, binding: BindingData): Promise<TopicData> {
    return this.mutate(async (topics, save) => {
      const topic = this.canonical(topics, id);
      if (topics.some((t) => t.id !== topic.id && !t.redirectTo && t.sessions.some((s) => s.sessionFile === binding.sessionFile))) throw new Error("Сессия уже привязана к другой теме");
      const existing = topic.sessions.find((s) => s.sessionFile === binding.sessionFile);
      if (existing && existing.sessionId !== binding.sessionId) throw new Error("Session ID не совпадает с привязкой");
      if (existing) Object.assign(existing, binding); else topic.sessions.push(binding);
      this.touch(topic); await save(topic); return topic;
    });
  }
  async changeBinding(id: string, file: string, change: (binding: BindingData) => void): Promise<void> {
    await this.mutate(async (topics, save) => {
      const topic = this.canonical(topics, id), binding = topic.sessions.find((b) => b.sessionFile === file);
      if (!binding) throw new Error("Привязка не найдена");
      change(binding); this.touch(topic); await save(topic);
    });
  }
  async start(): Promise<void> {
    this.stop(); this.closed = false;
    const generation = this.generation;
    try { await this.refresh(); } catch (error) { this.report((error as Error).message); }
    if (this.closed || generation !== this.generation) return;
    await this.armWatcher();
    if (this.closed || generation !== this.generation) return;
    // Safe filesystem refresh, not a source/PR poller. Also discovers a store created by another Pi.
    const tick = async () => {
      if (this.closed || generation !== this.generation) return;
      try { await this.refresh(); } catch (e) { this.report((e as Error).message); }
      if (!this.closed && generation === this.generation) {
        await this.armWatcher();
        if (this.closed || generation !== this.generation) return;
        this.refreshTimer = setTimeout(tick, 1500); this.refreshTimer.unref();
      }
    };
    this.refreshTimer = setTimeout(tick, 1500); this.refreshTimer.unref();
  }
  private async armWatcher(): Promise<void> {
    if (this.watcher || this.closed) return;
    // Watch only an existing validated directory. Poll fallback discovers its creation without files.
    try {
      if (!await this.directory() || this.closed || this.watcher) return;
      this.watcher = watch(this.root, () => { if (!this.closed) void this.refresh().catch((e) => this.report(e.message)); });
      this.watcher.on("error", () => { this.watcher?.close(); this.watcher = undefined; });
    } catch { /* refresh timer remains active */ }
  }
  stop(): void { this.closed = true; this.generation++; clearTimeout(this.refreshTimer); this.refreshTimer = undefined; this.watcher?.close(); this.watcher = undefined; }
}
