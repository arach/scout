import {
  ScopedMemoryError,
  ScopedMemoryStore,
  isScopedMemoryTrust,
  parseScopedMemoryDuration,
  type ScopedMemoryEntry,
  type ScopedMemoryHotBlock,
  type ScopedMemoryTrust,
} from "@openscout/runtime";

import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";

export const MEMORY_HELP = `scout memory — scoped durable memory shared across harnesses

Usage:
  scout memory put --scope <scope> --title <t> --body <b> [--tags a,b] [--pinned] [--source <ref>] [--trust explicit|receipt|inferred] [--ttl <duration>] [--json]
  scout memory search <query> [--scope <scope>] [--limit <n>] [--include-superseded] [--json]
  scout memory list [--scope <scope>] [--pinned] [--include-superseded] [--json]
  scout memory get <id> [--json]
  scout memory supersede <oldId> --title <t> --body <b> [--tags a,b] [--source <ref>] [--trust <level>] [--json]
  scout memory forget <id> [--json]
  scout memory hot-block [--scope <scope>]... [--max-bytes <n>] [--json]
  scout memory mirror [--dir <path>] [--json]

Scopes: operator, project:<repo>, role:<name>.
Trust: explicit (the operator said it; the default here), receipt (backed by a PR,
flight or commit; needs --source), inferred (an agent's guess; needs --source and
cannot be pinned). Pinned memories form the bounded hot block injected on wake.

The ledger is a local SQLite file: OPENSCOUT_MEMORY_DB, else memory/memory.sqlite
under the Scout state folder. A Markdown copy of each scope sits beside it.
Never store credentials; text that looks like one is refused.

Examples:
  scout memory put --scope operator --title "Package manager" --body "Prefer pnpm." --pinned
  scout memory search "release pin" --scope project:openscout
  scout memory hot-block --scope operator --scope role:reviewer`;

type MemoryFlags = {
  positionals: string[];
  values: Map<string, string[]>;
  switches: Set<string>;
};

const VALUE_FLAGS = new Set(["scope", "title", "body", "tags", "source", "trust", "ttl", "limit", "max-bytes", "dir"]);
const SWITCH_FLAGS = new Set(["pinned", "include-superseded", "include-expired"]);

function parseFlags(args: string[]): MemoryFlags {
  const flags: MemoryFlags = { positionals: [], values: new Map(), switches: new Set() };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!arg.startsWith("--")) {
      flags.positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = arg.slice(2, eq === -1 ? undefined : eq);
    if (SWITCH_FLAGS.has(name) && eq === -1) {
      flags.switches.add(name);
      continue;
    }
    if (!VALUE_FLAGS.has(name)) throw new ScoutCliError(`unknown option for scout memory: --${name}`);
    const value = eq === -1 ? args[++index] : arg.slice(eq + 1);
    if (value === undefined) throw new ScoutCliError(`--${name} needs a value`);
    flags.values.set(name, [...(flags.values.get(name) ?? []), value]);
  }
  return flags;
}

function one(flags: MemoryFlags, name: string): string | undefined {
  const values = flags.values.get(name);
  if (values && values.length > 1) throw new ScoutCliError(`--${name} was given more than once`);
  return values?.[0];
}

function required(flags: MemoryFlags, name: string, action: string): string {
  const value = one(flags, name);
  if (!value) throw new ScoutCliError(`scout memory ${action} needs --${name}`);
  return value;
}

function positiveInt(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new ScoutCliError(`--${name} must be a positive integer`);
  return parsed;
}

function trust(flags: MemoryFlags): ScopedMemoryTrust | undefined {
  const value = one(flags, "trust");
  if (value === undefined) return undefined;
  if (!isScopedMemoryTrust(value)) throw new ScoutCliError("--trust must be explicit, receipt, or inferred");
  return value;
}

function tags(flags: MemoryFlags): string[] | undefined {
  const values = flags.values.get("tags");
  return values?.flatMap(value => value.split(",")).map(tag => tag.trim()).filter(Boolean);
}

function onlyPositional(flags: MemoryFlags, action: string, label: string): string {
  if (flags.positionals.length !== 1) throw new ScoutCliError(`scout memory ${action} takes one ${label}`);
  return flags.positionals[0]!;
}

function noPositionals(flags: MemoryFlags, action: string): void {
  if (flags.positionals.length) throw new ScoutCliError(`unexpected argument for scout memory ${action}: ${flags.positionals[0]}`);
}

function renderEntry(entry: ScopedMemoryEntry): string {
  const marks = [entry.pinned ? "pinned" : null, entry.status !== "active" ? entry.status : null, entry.trust].filter(Boolean);
  return [
    `${entry.id}  ${entry.scope}  ${entry.title}  (${marks.join(", ")})`,
    `  ${entry.body.replace(/\n/g, "\n  ")}`,
    `  source: ${entry.sourceRef}${entry.tags.length ? `  tags: ${entry.tags.join(",")}` : ""}${entry.supersededBy ? `  superseded by: ${entry.supersededBy}` : ""}`,
  ].join("\n");
}

function renderEntries(entries: ScopedMemoryEntry[]): string {
  return entries.length ? entries.map(renderEntry).join("\n\n") : "No memories.";
}

function renderHotBlock(block: ScopedMemoryHotBlock): string {
  const summary = `(${block.bytes}/${block.maxBytes} bytes, ${block.included.length} included, ${block.omitted.length} omitted)`;
  return block.text ? `${block.text}\n${summary}` : `No pinned memories for ${block.scopes.join(", ")}. ${summary}`;
}

export type MemoryCommandOptions = { openStore?: () => ScopedMemoryStore };

export async function runMemoryCommand(context: ScoutCommandContext, args: string[], options: MemoryCommandOptions = {}): Promise<void> {
  const action = args[0];
  if (!action || action === "help" || action === "--help" || action === "-h" || args.includes("--help") || args.includes("-h")) {
    context.output.writeText(MEMORY_HELP);
    return;
  }
  const flags = parseFlags(args.slice(1));
  const store = options.openStore?.() ?? new ScopedMemoryStore({ env: context.env });
  try {
    runAction(context, store, action, flags);
  } catch (error) {
    if (error instanceof ScopedMemoryError) throw new ScoutCliError(error.message);
    throw error;
  } finally {
    store.close();
  }
}

function runAction(context: ScoutCommandContext, store: ScopedMemoryStore, action: string, flags: MemoryFlags): void {
  const { output } = context;
  switch (action) {
    case "put": {
      noPositionals(flags, action);
      const ttl = one(flags, "ttl");
      const entry = store.put({
        scope: required(flags, "scope", action),
        title: required(flags, "title", action),
        body: required(flags, "body", action),
        tags: tags(flags),
        pinned: flags.switches.has("pinned"),
        sourceRef: one(flags, "source"),
        trust: trust(flags),
        ttlMs: ttl === undefined ? undefined : parseScopedMemoryDuration(ttl),
      });
      output.writeValue({ entry }, value => `Saved ${renderEntry(value.entry)}`);
      return;
    }
    case "search": {
      if (!flags.positionals.length) throw new ScoutCliError("scout memory search needs a query");
      const hits = store.search(flags.positionals.join(" "), {
        scope: one(flags, "scope"),
        limit: positiveInt(one(flags, "limit"), "limit"),
        includeSuperseded: flags.switches.has("include-superseded"),
        includeExpired: flags.switches.has("include-expired"),
      });
      output.writeValue({ hits }, value => renderEntries(value.hits));
      return;
    }
    case "list": {
      noPositionals(flags, action);
      const entries = store.list({
        scope: one(flags, "scope"),
        pinned: flags.switches.has("pinned"),
        includeSuperseded: flags.switches.has("include-superseded"),
        includeExpired: flags.switches.has("include-expired"),
        limit: positiveInt(one(flags, "limit"), "limit"),
      });
      output.writeValue({ entries }, value => renderEntries(value.entries));
      return;
    }
    case "get": {
      const id = onlyPositional(flags, action, "memory id");
      const entry = store.get(id);
      if (!entry) throw new ScoutCliError(`memory ${id} not found`);
      output.writeValue({ entry }, value => renderEntry(value.entry));
      return;
    }
    case "supersede": {
      const id = onlyPositional(flags, action, "memory id");
      const entry = store.supersede(id, {
        title: required(flags, "title", action),
        body: required(flags, "body", action),
        tags: tags(flags),
        sourceRef: one(flags, "source"),
        trust: trust(flags),
      });
      output.writeValue({ entry, superseded: id }, value => `Superseded ${value.superseded}\n${renderEntry(value.entry)}`);
      return;
    }
    case "forget": {
      const entry = store.forget(onlyPositional(flags, action, "memory id"));
      output.writeValue({ entry }, value => `Forgot ${value.entry.id} (${value.entry.scope}: ${value.entry.title})`);
      return;
    }
    case "hot-block": {
      noPositionals(flags, action);
      const block = store.buildHotBlock({
        scopes: flags.values.get("scope") ?? ["operator"],
        maxBytes: positiveInt(one(flags, "max-bytes"), "max-bytes"),
      });
      output.writeValue(block, renderHotBlock);
      return;
    }
    case "mirror": {
      noPositionals(flags, action);
      const files = store.syncMarkdownMirror(one(flags, "dir") ?? store.mirrorDirectory);
      output.writeValue({ files }, value => value.files.length ? value.files.join("\n") : "No scopes to mirror.");
      return;
    }
    default:
      throw new ScoutCliError(`unknown memory action: ${action} (try: scout memory put|search|list|get|supersede|forget|hot-block|mirror)`);
  }
}
