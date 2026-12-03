import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";

import { Database } from "bun:sqlite";

import { resolveOpenScoutStateDirectory } from "../support-paths.js";

/**
 * Scoped durable memory: a small local SQLite + FTS5 ledger of facts that an
 * operator, a project, or a role should remember across harness sessions.
 * It needs no daemon. Each command opens the file, works, and closes it.
 */

export type ScopedMemoryScope = "operator" | `project:${string}` | `role:${string}`;
export type ScopedMemoryTrust = "explicit" | "receipt" | "inferred";
export type ScopedMemoryStatus = "active" | "superseded" | "expired" | "forgotten";

export const SCOPED_MEMORY_TRUST_LEVELS: readonly ScopedMemoryTrust[] = ["explicit", "receipt", "inferred"];

export type ScopedMemoryEntry = {
  id: string;
  scope: ScopedMemoryScope;
  title: string;
  body: string;
  tags: string[];
  pinned: boolean;
  trust: ScopedMemoryTrust;
  sourceRef: string;
  verifiedAt: number;
  createdAt: number;
  updatedAt: number;
  ttlAt: number | null;
  supersededBy: string | null;
  supersedes: string | null;
  forgottenAt: number | null;
  status: ScopedMemoryStatus;
};

export type ScopedMemorySearchHit = ScopedMemoryEntry & { rank: number };

export type ScopedMemoryPutInput = {
  scope: string;
  title: string;
  body: string;
  tags?: string[];
  pinned?: boolean;
  trust?: ScopedMemoryTrust;
  sourceRef?: string;
  /** Absolute expiry, epoch ms. */
  ttlAt?: number | null;
  /** Relative expiry, ms from now. Ignored when ttlAt is given. */
  ttlMs?: number | null;
};

export type ScopedMemorySupersedeInput = Omit<ScopedMemoryPutInput, "scope"> & { scope?: string };

export type ScopedMemoryReadOptions = {
  scope?: string;
  scopes?: string[];
  pinned?: boolean;
  includeSuperseded?: boolean;
  includeExpired?: boolean;
  limit?: number;
};

export type ScopedMemoryHotBlock = {
  scopes: ScopedMemoryScope[];
  text: string;
  bytes: number;
  maxBytes: number;
  included: string[];
  omitted: string[];
};

export type ScopedMemoryStoreOptions = {
  /** SQLite file. Defaults to OPENSCOUT_MEMORY_DB, then <state>/memory/memory.sqlite. */
  path?: string;
  /** Where the Markdown mirror is written after each write. null disables it. Defaults to the DB's folder. */
  mirrorDirectory?: string | null;
  env?: Record<string, string | undefined>;
  now?: () => number;
};

export class ScopedMemoryError extends Error {
  constructor(message: string, readonly code: "invalid_input" | "not_found" | "conflict" | "untrusted") {
    super(message);
    this.name = "ScopedMemoryError";
  }
}

export const SCOPED_MEMORY_LIMITS = {
  titleChars: 200,
  bodyBytes: 8 * 1024,
  tags: 16,
  tagChars: 48,
  sourceRefChars: 512,
  searchLimit: 100,
} as const;

export const SCOPED_MEMORY_HOT_BLOCK_BYTES = { operator: 1536, project: 2048, role: 3072 } as const;

const SCOPE_PATTERN = /^(?:operator|project:[A-Za-z0-9][A-Za-z0-9._@/-]{0,127}|role:[a-z0-9][a-z0-9._-]{0,63})$/;
const TAG_PATTERN = /^[a-z0-9][a-z0-9._:-]*$/;
const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:sk|rk)-[A-Za-z0-9_-]{20,}/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
];

export function resolveScopedMemoryDbPath(env: Record<string, string | undefined> = process.env): string {
  const override = env.OPENSCOUT_MEMORY_DB?.trim();
  if (override) return override;
  return join(resolveOpenScoutStateDirectory(env), "memory", "memory.sqlite");
}

export function validateScopedMemoryScope(scope: string): ScopedMemoryScope {
  const value = typeof scope === "string" ? scope.trim() : "";
  if (!SCOPE_PATTERN.test(value) || value.includes("..") || value.endsWith("/")) {
    throw new ScopedMemoryError(
      `invalid memory scope "${scope}": use operator, project:<repo>, or role:<name> (role names are lowercase)`,
      "invalid_input",
    );
  }
  return value as ScopedMemoryScope;
}

export function isScopedMemoryTrust(value: unknown): value is ScopedMemoryTrust {
  return typeof value === "string" && (SCOPED_MEMORY_TRUST_LEVELS as readonly string[]).includes(value);
}

/** The default hot-block byte budget for one scope. */
export function defaultScopedMemoryHotBlockBytes(scope: ScopedMemoryScope): number {
  if (scope === "operator") return SCOPED_MEMORY_HOT_BLOCK_BYTES.operator;
  return scope.startsWith("role:") ? SCOPED_MEMORY_HOT_BLOCK_BYTES.role : SCOPED_MEMORY_HOT_BLOCK_BYTES.project;
}

/** A file name for a scope's Markdown mirror: `operator.md`, `project--openscout.md`. */
export function scopedMemoryMirrorFileName(scope: ScopedMemoryScope): string {
  return `${scope.replace(":", "--").replace(/[^A-Za-z0-9._-]/g, "_")}.md`;
}

/** Parse a duration such as `90m`, `12h`, `30d`, `2w`, or a bare number of ms. */
export function parseScopedMemoryDuration(value: string): number {
  const match = /^(\d+)(ms|s|m|h|d|w)?$/.exec(value.trim());
  if (!match) throw new ScopedMemoryError(`invalid duration "${value}": use e.g. 90m, 12h, 30d, 2w`, "invalid_input");
  const amount = Number(match[1]);
  const unit = match[2] ?? "ms";
  const factor = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[unit]!;
  const ms = amount * factor;
  if (!Number.isSafeInteger(ms) || ms <= 0) throw new ScopedMemoryError(`invalid duration "${value}"`, "invalid_input");
  return ms;
}

type EntryRow = {
  id: string;
  scope: string;
  title: string;
  body: string;
  tags: string;
  pinned: number;
  trust: string;
  source_ref: string;
  verified_at: number;
  created_at: number;
  updated_at: number;
  ttl_at: number | null;
  superseded_by: string | null;
  supersedes: string | null;
  forgotten_at: number | null;
  rank?: number;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_entries (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  trust TEXT NOT NULL CHECK (trust IN ('explicit', 'receipt', 'inferred')),
  source_ref TEXT NOT NULL,
  verified_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  ttl_at INTEGER,
  superseded_by TEXT,
  supersedes TEXT,
  forgotten_at INTEGER
);
CREATE INDEX IF NOT EXISTS memory_entries_scope ON memory_entries (scope, pinned, updated_at);
CREATE VIRTUAL TABLE IF NOT EXISTS memory_entries_fts USING fts5(
  title, body, tags, scope,
  content='memory_entries', content_rowid='rowid',
  tokenize='unicode61 remove_diacritics 2'
);
CREATE TRIGGER IF NOT EXISTS memory_entries_ai AFTER INSERT ON memory_entries BEGIN
  INSERT INTO memory_entries_fts(rowid, title, body, tags, scope) VALUES (new.rowid, new.title, new.body, new.tags, new.scope);
END;
CREATE TRIGGER IF NOT EXISTS memory_entries_ad AFTER DELETE ON memory_entries BEGIN
  INSERT INTO memory_entries_fts(memory_entries_fts, rowid, title, body, tags, scope) VALUES ('delete', old.rowid, old.title, old.body, old.tags, old.scope);
END;
CREATE TRIGGER IF NOT EXISTS memory_entries_au AFTER UPDATE OF title, body, tags, scope ON memory_entries BEGIN
  INSERT INTO memory_entries_fts(memory_entries_fts, rowid, title, body, tags, scope) VALUES ('delete', old.rowid, old.title, old.body, old.tags, old.scope);
  INSERT INTO memory_entries_fts(rowid, title, body, tags, scope) VALUES (new.rowid, new.title, new.body, new.tags, new.scope);
END;
`;

const COLUMNS = "id, scope, title, body, tags, pinned, trust, source_ref, verified_at, created_at, updated_at, ttl_at, superseded_by, supersedes, forgotten_at";

function newEntryId(now: number): string {
  return `mem_${now.toString(36)}${randomBytes(6).toString("hex")}`;
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** Quote every term so user text never reaches FTS5 as query syntax. */
function ftsQuery(query: string): string {
  const terms = query.normalize("NFKC").match(/[\p{L}\p{N}_]+/gu) ?? [];
  return terms.slice(0, 16).map(term => `"${term}"`).join(" ");
}

export class ScopedMemoryStore {
  readonly path: string;
  readonly mirrorDirectory: string | null;
  private readonly db: Database;
  private readonly now: () => number;

  constructor(options: ScopedMemoryStoreOptions = {}) {
    this.path = options.path ?? resolveScopedMemoryDbPath(options.env);
    this.mirrorDirectory = options.mirrorDirectory === undefined ? dirname(this.path) : options.mirrorDirectory;
    this.now = options.now ?? Date.now;
    if (this.path !== ":memory:") mkdirSync(dirname(this.path), { recursive: true });
    this.db = new Database(this.path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  put(input: ScopedMemoryPutInput): ScopedMemoryEntry {
    const entry = this.prepareEntry(input, null);
    this.insert(entry);
    this.mirror(entry.scope);
    return this.mustGet(entry.id);
  }

  get(id: string): ScopedMemoryEntry | null {
    const row = this.db.query(`SELECT ${COLUMNS} FROM memory_entries WHERE id = ?`).get(id) as EntryRow | null;
    return row ? this.toEntry(row) : null;
  }

  /** Replace an active entry with a new one. The old entry stays readable by id and with includeSuperseded. */
  supersede(oldId: string, input: ScopedMemorySupersedeInput): ScopedMemoryEntry {
    const previous = this.get(oldId);
    if (!previous) throw new ScopedMemoryError(`memory ${oldId} not found`, "not_found");
    if (previous.status === "superseded") {
      throw new ScopedMemoryError(`memory ${oldId} is already superseded by ${previous.supersededBy}`, "conflict");
    }
    if (previous.status === "forgotten") throw new ScopedMemoryError(`memory ${oldId} was forgotten`, "conflict");
    if (input.scope !== undefined && validateScopedMemoryScope(input.scope) !== previous.scope) {
      throw new ScopedMemoryError(`a superseding memory stays in scope ${previous.scope}`, "invalid_input");
    }
    const entry = this.prepareEntry({
      scope: previous.scope,
      title: input.title,
      body: input.body,
      tags: input.tags ?? previous.tags,
      pinned: input.pinned ?? previous.pinned,
      trust: input.trust,
      sourceRef: input.sourceRef,
      ttlAt: input.ttlAt,
      ttlMs: input.ttlMs,
    }, previous.id);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.insert(entry);
      this.db.query("UPDATE memory_entries SET superseded_by = ?, updated_at = ? WHERE id = ? AND superseded_by IS NULL")
        .run(entry.id, entry.createdAt, previous.id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.mirror(previous.scope);
    return this.mustGet(entry.id);
  }

  /** Soft-delete. The entry leaves every read except get(id). */
  forget(id: string): ScopedMemoryEntry {
    const entry = this.get(id);
    if (!entry) throw new ScopedMemoryError(`memory ${id} not found`, "not_found");
    if (entry.forgottenAt === null) {
      const now = this.now();
      this.db.query("UPDATE memory_entries SET forgotten_at = ?, pinned = 0, updated_at = ? WHERE id = ?").run(now, now, id);
      this.mirror(entry.scope);
    }
    return this.mustGet(id);
  }

  list(options: ScopedMemoryReadOptions = {}): ScopedMemoryEntry[] {
    const { where, params } = this.filters(options);
    const limit = clampLimit(options.limit, 500);
    const rows = this.db.query(
      `SELECT ${COLUMNS} FROM memory_entries e WHERE ${where.join(" AND ")} ORDER BY pinned DESC, verified_at DESC, rowid DESC LIMIT ?`,
    ).all(...params, limit) as EntryRow[];
    return rows.map(row => this.toEntry(row));
  }

  search(query: string, options: ScopedMemoryReadOptions = {}): ScopedMemorySearchHit[] {
    const match = ftsQuery(query);
    if (!match) return [];
    const { where, params } = this.filters(options);
    const limit = clampLimit(options.limit, SCOPED_MEMORY_LIMITS.searchLimit, 20);
    const prefixed = COLUMNS.split(", ").map(column => `e.${column}`).join(", ");
    const rows = this.db.query(
      `SELECT ${prefixed}, bm25(memory_entries_fts, 4.0, 1.0, 2.0, 0.5) AS rank
       FROM memory_entries_fts JOIN memory_entries e ON e.rowid = memory_entries_fts.rowid
       WHERE memory_entries_fts MATCH ? AND ${where.join(" AND ")}
       ORDER BY rank, e.pinned DESC, e.verified_at DESC LIMIT ?`,
    ).all(match, ...params, limit) as EntryRow[];
    return rows.map(row => ({ ...this.toEntry(row), rank: row.rank ?? 0 }));
  }

  /**
   * Pinned, active memories as a bounded text block for a session wake.
   * Each scope gets its own budget (operator 1536 B, role 3072 B, project 2048 B)
   * unless maxBytes caps the whole block. Entries that do not fit are omitted whole.
   */
  buildHotBlock(options: { scopes: string[]; maxBytes?: number }): ScopedMemoryHotBlock {
    const scopes = [...new Set(options.scopes.map(validateScopedMemoryScope))];
    if (!scopes.length) throw new ScopedMemoryError("hot block needs at least one scope", "invalid_input");
    if (options.maxBytes !== undefined && (!Number.isInteger(options.maxBytes) || options.maxBytes <= 0)) {
      throw new ScopedMemoryError("maxBytes must be a positive integer", "invalid_input");
    }
    const maxBytes = options.maxBytes ?? scopes.reduce((sum, scope) => sum + defaultScopedMemoryHotBlockBytes(scope), 0);
    const included: string[] = [];
    const omitted: string[] = [];
    let text = "";
    for (const scope of scopes) {
      const entries = this.list({ scope, pinned: true });
      if (!entries.length) continue;
      const scopeBudget = options.maxBytes === undefined ? defaultScopedMemoryHotBlockBytes(scope) : maxBytes;
      const header = `${text ? "\n" : ""}## Memory: ${scope}\n`;
      let section = header;
      let sectionHasEntries = false;
      for (const entry of entries) {
        const line = `- ${entry.title}: ${entry.body.replace(/\s+/g, " ").trim()} [${entry.id}]\n`;
        const fitsScope = byteLength(section + line) <= scopeBudget;
        const fitsTotal = byteLength(text + section + line) <= maxBytes;
        if (fitsScope && fitsTotal) {
          section += line;
          sectionHasEntries = true;
          included.push(entry.id);
        } else {
          omitted.push(entry.id);
        }
      }
      if (sectionHasEntries) text += section;
    }
    return { scopes, text, bytes: byteLength(text), maxBytes, included, omitted };
  }

  renderScopeMarkdown(scopeInput: string): string {
    const scope = validateScopedMemoryScope(scopeInput);
    const entries = this.list({ scope });
    const lines = [
      `# Scout memory: ${scope}`,
      "",
      "Generated from the Scout memory ledger. Edits here are overwritten; use `scout memory`.",
      "",
    ];
    if (!entries.length) lines.push("_No active memories._", "");
    for (const entry of entries) {
      lines.push(`## ${entry.title}${entry.pinned ? " (pinned)" : ""}`, "", entry.body.trim(), "");
      const meta = [
        `id: \`${entry.id}\``,
        `trust: ${entry.trust}`,
        `source: ${entry.sourceRef}`,
        `verified: ${new Date(entry.verifiedAt).toISOString()}`,
        ...(entry.tags.length ? [`tags: ${entry.tags.join(", ")}`] : []),
        ...(entry.ttlAt !== null ? [`expires: ${new Date(entry.ttlAt).toISOString()}`] : []),
        ...(entry.supersedes ? [`supersedes: \`${entry.supersedes}\``] : []),
      ];
      lines.push(...meta.map(item => `- ${item}`), "");
    }
    return lines.join("\n");
  }

  /** Write one Markdown file per scope that has, or had, entries. Returns the files written. */
  syncMarkdownMirror(directory: string | null = this.mirrorDirectory, scopes?: string[]): string[] {
    if (!directory) return [];
    mkdirSync(directory, { recursive: true });
    const selected = scopes
      ? scopes.map(validateScopedMemoryScope)
      : (this.db.query("SELECT DISTINCT scope FROM memory_entries ORDER BY scope").all() as Array<{ scope: string }>)
        .map(row => row.scope as ScopedMemoryScope);
    const written: string[] = [];
    for (const scope of selected) {
      const file = join(directory, scopedMemoryMirrorFileName(scope));
      const temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, this.renderScopeMarkdown(scope), { mode: 0o600 });
      renameSync(temp, file);
      written.push(file);
    }
    return written;
  }

  /** Scopes known to the ledger, with active entry counts. */
  scopes(): Array<{ scope: ScopedMemoryScope; active: number; pinned: number }> {
    const now = this.now();
    const rows = this.db.query(
      `SELECT scope, COUNT(*) AS active, SUM(pinned) AS pinned FROM memory_entries
       WHERE forgotten_at IS NULL AND superseded_by IS NULL AND (ttl_at IS NULL OR ttl_at > ?)
       GROUP BY scope ORDER BY scope`,
    ).all(now) as Array<{ scope: string; active: number; pinned: number | null }>;
    return rows.map(row => ({ scope: row.scope as ScopedMemoryScope, active: row.active, pinned: row.pinned ?? 0 }));
  }

  private mirror(scope: ScopedMemoryScope): void {
    if (this.mirrorDirectory) this.syncMarkdownMirror(this.mirrorDirectory, [scope]);
  }

  private filters(options: ScopedMemoryReadOptions): { where: string[]; params: (string | number)[] } {
    const where = ["e.forgotten_at IS NULL"];
    const params: (string | number)[] = [];
    const scopes = [...(options.scope ? [options.scope] : []), ...(options.scopes ?? [])].map(validateScopedMemoryScope);
    if (scopes.length) {
      where.push(`e.scope IN (${scopes.map(() => "?").join(", ")})`);
      params.push(...scopes);
    }
    if (options.pinned) where.push("e.pinned = 1");
    if (!options.includeSuperseded) where.push("e.superseded_by IS NULL");
    if (!options.includeExpired) {
      where.push("(e.ttl_at IS NULL OR e.ttl_at > ?)");
      params.push(this.now());
    }
    return { where, params };
  }

  private prepareEntry(input: ScopedMemoryPutInput, supersedes: string | null): Omit<ScopedMemoryEntry, "status"> {
    const scope = validateScopedMemoryScope(input.scope);
    const title = (input.title ?? "").replace(/\s+/g, " ").trim();
    const body = (input.body ?? "").trim();
    if (!title) throw new ScopedMemoryError("memory title is required", "invalid_input");
    if (title.length > SCOPED_MEMORY_LIMITS.titleChars) {
      throw new ScopedMemoryError(`memory title is longer than ${SCOPED_MEMORY_LIMITS.titleChars} characters`, "invalid_input");
    }
    if (!body) throw new ScopedMemoryError("memory body is required", "invalid_input");
    if (byteLength(body) > SCOPED_MEMORY_LIMITS.bodyBytes) {
      throw new ScopedMemoryError(`memory body is larger than ${SCOPED_MEMORY_LIMITS.bodyBytes} bytes; keep memories concise`, "invalid_input");
    }
    if (SECRET_PATTERNS.some(pattern => pattern.test(title) || pattern.test(body))) {
      throw new ScopedMemoryError("memory looks like it contains a credential; Scout memory never stores secrets", "untrusted");
    }
    const tags = normalizeTags(input.tags ?? []);
    const trust = input.trust ?? "explicit";
    if (!isScopedMemoryTrust(trust)) {
      throw new ScopedMemoryError(`invalid trust "${String(trust)}": use explicit, receipt, or inferred`, "invalid_input");
    }
    const sourceRef = (input.sourceRef ?? (trust === "explicit" ? "operator" : "")).trim();
    if (!sourceRef) {
      throw new ScopedMemoryError(`a ${trust} memory needs a source ref (a PR URL, flight id, or commit)`, "untrusted");
    }
    if (sourceRef.length > SCOPED_MEMORY_LIMITS.sourceRefChars) throw new ScopedMemoryError("source ref is too long", "invalid_input");
    const pinned = input.pinned === true;
    if (pinned && trust === "inferred") {
      throw new ScopedMemoryError("an inferred memory cannot be pinned; confirm it first (trust explicit or receipt)", "untrusted");
    }
    const now = this.now();
    let ttlAt: number | null = null;
    if (input.ttlAt !== undefined && input.ttlAt !== null) ttlAt = input.ttlAt;
    else if (input.ttlMs !== undefined && input.ttlMs !== null) ttlAt = now + input.ttlMs;
    if (ttlAt !== null && (!Number.isSafeInteger(ttlAt) || ttlAt <= now)) {
      throw new ScopedMemoryError("memory expiry must be in the future", "invalid_input");
    }
    return {
      id: newEntryId(now),
      scope,
      title,
      body,
      tags,
      pinned,
      trust,
      sourceRef,
      verifiedAt: now,
      createdAt: now,
      updatedAt: now,
      ttlAt,
      supersededBy: null,
      supersedes,
      forgottenAt: null,
    };
  }

  private insert(entry: Omit<ScopedMemoryEntry, "status">): void {
    this.db.query(
      `INSERT INTO memory_entries (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      entry.id, entry.scope, entry.title, entry.body, JSON.stringify(entry.tags), entry.pinned ? 1 : 0, entry.trust,
      entry.sourceRef, entry.verifiedAt, entry.createdAt, entry.updatedAt, entry.ttlAt, entry.supersededBy,
      entry.supersedes, entry.forgottenAt,
    );
  }

  private mustGet(id: string): ScopedMemoryEntry {
    const entry = this.get(id);
    if (!entry) throw new ScopedMemoryError(`memory ${id} not found`, "not_found");
    return entry;
  }

  private toEntry(row: EntryRow): ScopedMemoryEntry {
    const status: ScopedMemoryStatus = row.forgotten_at !== null
      ? "forgotten"
      : row.superseded_by !== null
        ? "superseded"
        : row.ttl_at !== null && row.ttl_at <= this.now()
          ? "expired"
          : "active";
    let tags: string[] = [];
    try {
      const parsed = JSON.parse(row.tags);
      if (Array.isArray(parsed)) tags = parsed.filter((tag): tag is string => typeof tag === "string");
    } catch {
      tags = [];
    }
    return {
      id: row.id,
      scope: row.scope as ScopedMemoryScope,
      title: row.title,
      body: row.body,
      tags,
      pinned: row.pinned === 1,
      trust: row.trust as ScopedMemoryTrust,
      sourceRef: row.source_ref,
      verifiedAt: row.verified_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ttlAt: row.ttl_at,
      supersededBy: row.superseded_by,
      supersedes: row.supersedes,
      forgottenAt: row.forgotten_at,
      status,
    };
  }
}

function normalizeTags(tags: string[]): string[] {
  const normalized = [...new Set(tags.map(tag => String(tag).trim().toLowerCase()).filter(Boolean))];
  if (normalized.length > SCOPED_MEMORY_LIMITS.tags) {
    throw new ScopedMemoryError(`a memory takes at most ${SCOPED_MEMORY_LIMITS.tags} tags`, "invalid_input");
  }
  for (const tag of normalized) {
    if (tag.length > SCOPED_MEMORY_LIMITS.tagChars || !TAG_PATTERN.test(tag)) {
      throw new ScopedMemoryError(`invalid tag "${tag}": lowercase letters, digits, and . _ : -`, "invalid_input");
    }
  }
  return normalized;
}

function clampLimit(value: number | undefined, max: number, fallback = max): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0) throw new ScopedMemoryError("limit must be a positive integer", "invalid_input");
  return Math.min(value, max);
}

/** Open the store, run one operation, and close it. */
export function withScopedMemoryStore<T>(options: ScopedMemoryStoreOptions, run: (store: ScopedMemoryStore) => T): T {
  const store = new ScopedMemoryStore(options);
  try {
    return run(store);
  } finally {
    store.close();
  }
}
