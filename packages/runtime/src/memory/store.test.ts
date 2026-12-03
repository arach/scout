import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ScopedMemoryError,
  ScopedMemoryStore,
  parseScopedMemoryDuration,
  resolveScopedMemoryDbPath,
  scopedMemoryMirrorFileName,
  validateScopedMemoryScope,
} from "./store.js";

const roots: string[] = [];
const stores: ScopedMemoryStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(options: { mirror?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "scout-memory-"));
  roots.push(root);
  let now = 1_700_000_000_000;
  const clock = { advance: (ms: number) => { now += ms; } };
  const store = new ScopedMemoryStore({
    path: join(root, "memory.sqlite"),
    mirrorDirectory: options.mirror ? join(root, "mirror") : null,
    now: () => now,
  });
  stores.push(store);
  return { root, store, clock };
}

function expectMemoryError(run: () => unknown, code: ScopedMemoryError["code"], text?: string) {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ScopedMemoryError);
    expect((error as ScopedMemoryError).code).toBe(code);
    if (text) expect((error as Error).message).toContain(text);
    return;
  }
  throw new Error("expected a ScopedMemoryError");
}

describe("scopes", () => {
  test("accept operator, project and role scopes", () => {
    expect(validateScopedMemoryScope("operator")).toBe("operator");
    expect(validateScopedMemoryScope("project:openscout")).toBe("project:openscout");
    expect(validateScopedMemoryScope("project:org/repo")).toBe("project:org/repo");
    expect(validateScopedMemoryScope("role:reviewer")).toBe("role:reviewer");
  });

  test.each(["", "global", "operator:x", "project:", "project:../etc", "project:a/", "role:Reviewer", "role:", "project: x"])(
    "reject %p", scope => expectMemoryError(() => validateScopedMemoryScope(scope), "invalid_input"),
  );

  test("mirror file names are filesystem safe", () => {
    expect(scopedMemoryMirrorFileName("operator")).toBe("operator.md");
    expect(scopedMemoryMirrorFileName("project:org/repo")).toBe("project--org_repo.md");
    expect(scopedMemoryMirrorFileName("role:code-reviewer")).toBe("role--code-reviewer.md");
  });

  test("the DB path honors OPENSCOUT_MEMORY_DB", () => {
    expect(resolveScopedMemoryDbPath({ OPENSCOUT_MEMORY_DB: "/x/m.sqlite" })).toBe("/x/m.sqlite");
    expect(resolveScopedMemoryDbPath({ HOME: "/home/u" }).endsWith(join("memory", "memory.sqlite"))).toBe(true);
  });

  test("durations parse", () => {
    expect(parseScopedMemoryDuration("90m")).toBe(5_400_000);
    expect(parseScopedMemoryDuration("2d")).toBe(172_800_000);
    expectMemoryError(() => parseScopedMemoryDuration("soon"), "invalid_input");
    expectMemoryError(() => parseScopedMemoryDuration("0h"), "invalid_input");
  });
});

describe("CRUD", () => {
  test("put then get round-trips every field", () => {
    const { store } = fixture();
    const entry = store.put({
      scope: "project:openscout",
      title: "  Release   pin ",
      body: "Releases build against the exact core pin.",
      tags: ["Release", "release", "core"],
      pinned: true,
      sourceRef: "https://example.invalid/pull/1",
      trust: "receipt",
    });
    expect(entry.id).toMatch(/^mem_[a-z0-9]+$/);
    expect(entry).toMatchObject({
      scope: "project:openscout",
      title: "Release pin",
      tags: ["release", "core"],
      pinned: true,
      trust: "receipt",
      status: "active",
      supersededBy: null,
      forgottenAt: null,
      ttlAt: null,
      verifiedAt: 1_700_000_000_000,
    });
    expect(store.get(entry.id)).toEqual(entry);
    expect(store.get("mem_missing")).toBeNull();
  });

  test("explicit trust defaults the source to operator", () => {
    const { store } = fixture();
    expect(store.put({ scope: "operator", title: "t", body: "b" })).toMatchObject({ trust: "explicit", sourceRef: "operator" });
  });

  test("list filters by scope and pinned, pinned first", () => {
    const { store, clock } = fixture();
    const a = store.put({ scope: "operator", title: "a", body: "a" });
    clock.advance(1);
    const b = store.put({ scope: "operator", title: "b", body: "b", pinned: true });
    clock.advance(1);
    store.put({ scope: "role:reviewer", title: "c", body: "c" });
    expect(store.list({ scope: "operator" }).map(e => e.id)).toEqual([b.id, a.id]);
    expect(store.list({ scope: "operator", pinned: true }).map(e => e.id)).toEqual([b.id]);
    expect(store.list().length).toBe(3);
    expect(store.scopes()).toEqual([
      { scope: "operator", active: 2, pinned: 1 },
      { scope: "role:reviewer", active: 1, pinned: 0 },
    ]);
  });

  test("forget hides an entry everywhere except get", () => {
    const { store } = fixture();
    const entry = store.put({ scope: "operator", title: "Prefers pnpm", body: "Use pnpm for Node projects.", pinned: true });
    const forgotten = store.forget(entry.id);
    expect(forgotten.status).toBe("forgotten");
    expect(forgotten.pinned).toBe(false);
    expect(store.list({ includeSuperseded: true, includeExpired: true })).toEqual([]);
    expect(store.search("pnpm", { includeSuperseded: true })).toEqual([]);
    expect(store.buildHotBlock({ scopes: ["operator"] }).included).toEqual([]);
    expect(store.get(entry.id)?.status).toBe("forgotten");
    expect(store.forget(entry.id).forgottenAt).toBe(forgotten.forgottenAt);
    expectMemoryError(() => store.forget("mem_missing"), "not_found");
  });
});

describe("input and trust boundary", () => {
  test("rejects empty, oversized and malformed input", () => {
    const { store } = fixture();
    expectMemoryError(() => store.put({ scope: "operator", title: "", body: "b" }), "invalid_input", "title");
    expectMemoryError(() => store.put({ scope: "operator", title: "t", body: "  " }), "invalid_input", "body");
    expectMemoryError(() => store.put({ scope: "operator", title: "x".repeat(201), body: "b" }), "invalid_input");
    expectMemoryError(() => store.put({ scope: "operator", title: "t", body: "x".repeat(9000) }), "invalid_input", "concise");
    expectMemoryError(() => store.put({ scope: "operator", title: "t", body: "b", tags: ["has space"] }), "invalid_input", "tag");
    expectMemoryError(() => store.put({ scope: "nope", title: "t", body: "b" }), "invalid_input", "scope");
    expectMemoryError(() => store.put({ scope: "operator", title: "t", body: "b", trust: "rumor" as never }), "invalid_input");
  });

  test("never stores credential-shaped text", () => {
    const { store } = fixture();
    expectMemoryError(() => store.put({ scope: "operator", title: "key", body: "token ghp_abcdefghijklmnopqrstuvwxyz0123456789" }), "untrusted", "credential");
    expectMemoryError(() => store.put({ scope: "operator", title: "k", body: "-----BEGIN RSA PRIVATE KEY-----" }), "untrusted");
  });

  test("receipt and inferred memories need provenance; inferred cannot pin", () => {
    const { store } = fixture();
    expectMemoryError(() => store.put({ scope: "operator", title: "t", body: "b", trust: "receipt" }), "untrusted", "source ref");
    expectMemoryError(() => store.put({ scope: "operator", title: "t", body: "b", trust: "inferred" }), "untrusted", "source ref");
    expectMemoryError(
      () => store.put({ scope: "operator", title: "t", body: "b", trust: "inferred", sourceRef: "flight:1", pinned: true }),
      "untrusted", "cannot be pinned",
    );
    expect(store.put({ scope: "operator", title: "t", body: "b", trust: "inferred", sourceRef: "flight:1" }).trust).toBe("inferred");
  });
});

describe("search", () => {
  test("ranks title matches above body matches and quotes user syntax", () => {
    const { store } = fixture();
    const body = store.put({ scope: "project:openscout", title: "Release process", body: "The worktree janitor retires copies." });
    const title = store.put({ scope: "project:openscout", title: "Worktree janitor", body: "Runs nightly." });
    store.put({ scope: "operator", title: "Unrelated", body: "Coffee preferences." });
    const hits = store.search("worktree janitor");
    expect(hits.map(hit => hit.id)).toEqual([title.id, body.id]);
    expect(hits[0]!.rank).toBeLessThan(hits[1]!.rank);
    expect(store.search("janitor OR coffee NEAR(\"x\")").length).toBe(0);
    expect(store.search("\"*^:()").length).toBe(0);
  });

  test("matches tags and filters by scope and limit", () => {
    const { store } = fixture();
    store.put({ scope: "role:reviewer", title: "Check tests", body: "Ask for the exact command.", tags: ["review-gate"] });
    store.put({ scope: "operator", title: "Gate", body: "Review gate is local.", tags: ["review-gate"] });
    expect(store.search("review").length).toBe(2);
    expect(store.search("review", { scope: "role:reviewer" }).map(hit => hit.scope)).toEqual(["role:reviewer"]);
    expect(store.search("review", { limit: 1 }).length).toBe(1);
  });
});

describe("supersession", () => {
  test("hides the old entry by default and keeps it auditable", () => {
    const { store, clock } = fixture();
    const old = store.put({ scope: "operator", title: "Editor", body: "Uses vim daily.", tags: ["editor"], pinned: true });
    clock.advance(10);
    const next = store.supersede(old.id, { title: "Editor", body: "Uses helix daily.", sourceRef: "operator" });
    expect(next).toMatchObject({ scope: "operator", supersedes: old.id, tags: ["editor"], pinned: true, status: "active" });
    expect(store.get(old.id)).toMatchObject({ status: "superseded", supersededBy: next.id });
    expect(store.list().map(e => e.id)).toEqual([next.id]);
    expect(store.list({ includeSuperseded: true }).map(e => e.id).sort()).toEqual([next.id, old.id].sort());
    expect(store.search("vim").length).toBe(0);
    expect(store.search("vim", { includeSuperseded: true }).map(hit => hit.id)).toEqual([old.id]);
    expect(store.buildHotBlock({ scopes: ["operator"] }).included).toEqual([next.id]);
  });

  test("refuses to supersede twice, forgotten entries, or across scopes", () => {
    const { store } = fixture();
    const old = store.put({ scope: "operator", title: "a", body: "a" });
    store.supersede(old.id, { title: "b", body: "b" });
    expectMemoryError(() => store.supersede(old.id, { title: "c", body: "c" }), "conflict", "already superseded");
    const gone = store.forget(store.put({ scope: "operator", title: "d", body: "d" }).id);
    expectMemoryError(() => store.supersede(gone.id, { title: "e", body: "e" }), "conflict");
    const other = store.put({ scope: "operator", title: "f", body: "f" });
    expectMemoryError(() => store.supersede(other.id, { scope: "role:x", title: "g", body: "g" }), "invalid_input");
    expectMemoryError(() => store.supersede("mem_missing", { title: "g", body: "g" }), "not_found");
  });
});

describe("TTL", () => {
  test("expired entries drop out of reads but stay readable by id", () => {
    const { store, clock } = fixture();
    const entry = store.put({ scope: "operator", title: "Freeze", body: "Release freeze this week.", ttlMs: 1_000, pinned: true });
    expect(entry.ttlAt).toBe(1_700_000_001_000);
    expect(store.search("freeze").length).toBe(1);
    clock.advance(1_000);
    expect(store.get(entry.id)?.status).toBe("expired");
    expect(store.list()).toEqual([]);
    expect(store.search("freeze")).toEqual([]);
    expect(store.list({ includeExpired: true }).map(e => e.id)).toEqual([entry.id]);
    expect(store.buildHotBlock({ scopes: ["operator"] }).text).toBe("");
  });

  test("rejects an expiry in the past", () => {
    const { store } = fixture();
    expectMemoryError(() => store.put({ scope: "operator", title: "t", body: "b", ttlAt: 1 }), "invalid_input", "future");
  });
});

describe("hot block", () => {
  test("includes only pinned active memories and enforces the default budgets", () => {
    const { store, clock } = fixture();
    store.put({ scope: "operator", title: "Unpinned", body: "never in the block" });
    const ids: string[] = [];
    for (let index = 0; index < 20; index += 1) {
      clock.advance(1);
      ids.push(store.put({ scope: "operator", title: `Fact ${index}`, body: "x".repeat(100), pinned: true }).id);
    }
    const block = store.buildHotBlock({ scopes: ["operator"] });
    expect(block.maxBytes).toBe(1536);
    expect(block.bytes).toBeLessThanOrEqual(1536);
    expect(Buffer.byteLength(block.text)).toBe(block.bytes);
    expect(block.text.startsWith("## Memory: operator\n")).toBe(true);
    expect(block.text).not.toContain("Unpinned");
    expect(block.included.length).toBeGreaterThan(0);
    expect(block.included.length + block.omitted.length).toBe(20);
    expect(block.included[0]).toBe(ids.at(-1)!); // Newest verified first.

    const role = store.put({ scope: "role:reviewer", title: "Role fact", body: "y".repeat(2000), pinned: true });
    const roleBlock = store.buildHotBlock({ scopes: ["role:reviewer"] });
    expect(roleBlock.maxBytes).toBe(3072);
    expect(roleBlock.included).toEqual([role.id]);
  });

  test("an explicit maxBytes caps the whole block, counting multibyte text", () => {
    const { store } = fixture();
    store.put({ scope: "operator", title: "Café", body: "é".repeat(60), pinned: true });
    store.put({ scope: "role:reviewer", title: "R", body: "short", pinned: true });
    const block = store.buildHotBlock({ scopes: ["operator", "role:reviewer"], maxBytes: 100 });
    expect(block.bytes).toBeLessThanOrEqual(100);
    expect(block.omitted.length).toBe(1);
    expect(block.text).toContain("## Memory: role:reviewer");
    expectMemoryError(() => store.buildHotBlock({ scopes: [] }), "invalid_input");
    expectMemoryError(() => store.buildHotBlock({ scopes: ["operator"], maxBytes: 0 }), "invalid_input");
  });
});

describe("Markdown mirror", () => {
  test("renders a scope and rewrites it after every write", () => {
    const { root, store } = fixture({ mirror: true });
    const entry = store.put({ scope: "project:org/repo", title: "Core pin", body: "Exact pin.", tags: ["release"], pinned: true, sourceRef: "commit:abc123", trust: "receipt" });
    const file = join(root, "mirror", "project--org_repo.md");
    expect(existsSync(file)).toBe(true);
    const text = readFileSync(file, "utf8");
    expect(text).toContain("# Scout memory: project:org/repo");
    expect(text).toContain("## Core pin (pinned)");
    expect(text).toContain(`id: \`${entry.id}\``);
    expect(text).toContain("trust: receipt");
    expect(text).toContain("source: commit:abc123");
    expect(text).toContain("tags: release");
    store.forget(entry.id);
    expect(readFileSync(file, "utf8")).toContain("_No active memories._");
  });

  test("syncMarkdownMirror writes every known scope to a chosen folder", () => {
    const { root, store } = fixture();
    store.put({ scope: "operator", title: "a", body: "a" });
    store.put({ scope: "role:reviewer", title: "b", body: "b" });
    const written = store.syncMarkdownMirror(join(root, "out"));
    expect(written.map(path => path.slice(root.length + 5)).sort()).toEqual(["operator.md", "role--reviewer.md"]);
    expect(store.renderScopeMarkdown("operator")).toContain("## a");
  });
});

test("data persists across store instances", () => {
  const { root, store } = fixture();
  const entry = store.put({ scope: "operator", title: "Persist", body: "Survives reopen." });
  store.close();
  stores.splice(stores.indexOf(store), 1);
  const reopened = new ScopedMemoryStore({ path: join(root, "memory.sqlite"), mirrorDirectory: null });
  stores.push(reopened);
  expect(reopened.get(entry.id)?.title).toBe("Persist");
  expect(reopened.search("survives").map(hit => hit.id)).toEqual([entry.id]);
});
