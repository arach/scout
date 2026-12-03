import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { SCOPED_MEMORY_LIMITS, SCOPED_MEMORY_TRUST_LEVELS, ScopedMemoryError, ScopedMemoryStore } from "@openscout/runtime";

const SCOPE = "operator, project:<repo>, or role:<name>.";
const scope = z.string().min(1).max(160).describe(`Memory scope: ${SCOPE}`);
const id = z.string().regex(/^mem_[a-z0-9]+$/).describe("Memory id (mem_...).");
const title = z.string().min(1).max(SCOPED_MEMORY_LIMITS.titleChars).describe("Short summary.");
const body = z.string().min(1).max(SCOPED_MEMORY_LIMITS.bodyBytes).describe("The concise fact to remember. Never a credential.");
const tags = z.array(z.string().min(1).max(SCOPED_MEMORY_LIMITS.tagChars)).max(SCOPED_MEMORY_LIMITS.tags).optional();
const trust = z.enum(SCOPED_MEMORY_TRUST_LEVELS as [string, ...string[]]).optional()
  .describe("explicit: the operator stated it. receipt: a PR, flight or commit backs it. inferred (default): your own conclusion. receipt and inferred need sourceRef; inferred cannot be pinned.");
const sourceRef = z.string().min(1).max(SCOPED_MEMORY_LIMITS.sourceRefChars).optional()
  .describe("Provenance: a PR URL, flight id, commit SHA, or operator.");

export type MemoryToolsDependencies = { openStore: () => ScopedMemoryStore };

function answer(deps: MemoryToolsDependencies, run: (store: ScopedMemoryStore) => unknown) {
  let store: ScopedMemoryStore | undefined;
  try {
    store = deps.openStore();
    return { content: [{ type: "text" as const, text: JSON.stringify(run(store), null, 2) }] };
  } catch (error) {
    if (!(error instanceof ScopedMemoryError)) throw error;
    return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: error.message, code: error.code }, null, 2) }], isError: true };
  } finally {
    store?.close();
  }
}

/** Register the scoped durable memory tools (`memory_*`) over the local memory ledger. */
export function registerMemoryTools(server: McpServer, deps: MemoryToolsDependencies): void {
  server.registerTool("memory_search", {
    title: "Scout · Search Memory",
    description: "Full-text search of Scout's durable memory for the operator, projects and roles, ranked best first. Superseded, expired and forgotten memories are left out unless includeSuperseded is set.",
    inputSchema: z.strictObject({
      query: z.string().min(1).max(500),
      scope: scope.optional(),
      limit: z.number().int().min(1).max(SCOPED_MEMORY_LIMITS.searchLimit).optional(),
      includeSuperseded: z.boolean().optional(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (args) => answer(deps, store => ({
    hits: store.search(args.query, { scope: args.scope, limit: args.limit, includeSuperseded: args.includeSuperseded }),
  })));

  server.registerTool("memory_get", {
    title: "Scout · Get Memory",
    description: "Read one memory by id, whatever its status (active, superseded, expired or forgotten).",
    inputSchema: z.strictObject({ id }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (args) => answer(deps, store => {
    const entry = store.get(args.id);
    if (!entry) throw new ScopedMemoryError(`memory ${args.id} not found`, "not_found");
    return { entry };
  }));

  server.registerTool("memory_put", {
    title: "Scout · Remember",
    description: `Save one concise, durable fact to Scout memory in a scope (${SCOPE}). Search first; to change a fact, use memory_supersede instead of saving a duplicate. Pinned memories are injected when a session wakes, so pin only what every session in the scope needs.`,
    inputSchema: z.strictObject({
      scope, title, body, tags,
      pinned: z.boolean().optional(),
      trust,
      sourceRef,
      ttlMs: z.number().int().positive().optional().describe("Expire after this many milliseconds."),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, (args) => answer(deps, store => ({
    entry: store.put({
      scope: args.scope, title: args.title, body: args.body, tags: args.tags, pinned: args.pinned,
      trust: (args.trust ?? "inferred") as never, sourceRef: args.sourceRef, ttlMs: args.ttlMs,
    }),
  })));

  server.registerTool("memory_supersede", {
    title: "Scout · Supersede Memory",
    description: "Replace an active memory with a corrected one in the same scope. The old memory stays auditable by id but leaves default reads. Tags and pinning carry over unless given.",
    inputSchema: z.strictObject({ id, title, body, tags, pinned: z.boolean().optional(), trust, sourceRef }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, (args) => answer(deps, store => ({
    superseded: args.id,
    entry: store.supersede(args.id, {
      title: args.title, body: args.body, tags: args.tags, pinned: args.pinned,
      trust: (args.trust ?? "inferred") as never, sourceRef: args.sourceRef,
    }),
  })));

  server.registerTool("memory_forget", {
    title: "Scout · Forget Memory",
    description: "Forget a memory: it leaves search, lists and wake blocks. It stays readable by id for audit.",
    inputSchema: z.strictObject({ id }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, (args) => answer(deps, store => ({ entry: store.forget(args.id) })));
}
