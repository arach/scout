import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { runMemoryCommand } from "./memory.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "scout-memory-cli-"));
  roots.push(root);
  const env = { ...process.env, OPENSCOUT_MEMORY_DB: join(root, "memory.sqlite") };
  const run = async (args: string[], json = true) => {
    const lines: string[] = [];
    const context = createScoutCommandContext({ env, outputMode: json ? "json" : "plain", stdout: line => lines.push(line) });
    await runMemoryCommand(context, args);
    const text = lines.join("\n");
    return json ? JSON.parse(text) : text;
  };
  return { root, run };
}

test("scout memory covers the full lifecycle", async () => {
  const { root, run } = fixture();
  const { entry } = await run(["put", "--scope", "operator", "--title", "Package manager", "--body", "Prefer pnpm.", "--tags", "node,tooling", "--pinned"]);
  expect(entry).toMatchObject({ scope: "operator", tags: ["node", "tooling"], pinned: true, trust: "explicit", sourceRef: "operator" });
  expect(existsSync(join(root, "operator.md"))).toBe(true);

  expect((await run(["search", "pnpm"])).hits.map((hit: { id: string }) => hit.id)).toEqual([entry.id]);
  expect((await run(["get", entry.id])).entry.title).toBe("Package manager");

  const next = await run(["supersede", entry.id, "--title", "Package manager", "--body", "Prefer bun in Scout repos.", "--source", "operator"]);
  expect(next.superseded).toBe(entry.id);
  expect((await run(["list"])).entries.map((e: { id: string }) => e.id)).toEqual([next.entry.id]);
  expect((await run(["list", "--include-superseded"])).entries.length).toBe(2);
  expect((await run(["list", "--pinned", "--scope", "operator"])).entries.length).toBe(1);

  const block = await run(["hot-block", "--scope", "operator", "--max-bytes", "4096"]);
  expect(block).toMatchObject({ maxBytes: 4096, included: [next.entry.id] });
  expect(block.text).toContain("Prefer bun in Scout repos.");

  expect((await run(["forget", next.entry.id])).entry.status).toBe("forgotten");
  expect((await run(["search", "bun"])).hits).toEqual([]);
  expect(await run(["hot-block"], false)).toContain("No pinned memories for operator.");
});

test("scout memory put honors --ttl and --trust", async () => {
  const { run } = fixture();
  const { entry } = await run(["put", "--scope=role:reviewer", "--title=Freeze", "--body=Freeze until Friday.", "--ttl=2d", "--trust=receipt", "--source=pr:7"]);
  expect(entry.ttlAt - entry.createdAt).toBe(172_800_000);
  expect(entry.trust).toBe("receipt");
});

test("scout memory reports usage errors as CLI errors", async () => {
  const { run } = fixture();
  const fails = async (args: string[], text: string) => {
    const error = await run(args).then(() => null, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(ScoutCliError);
    expect((error as Error).message).toContain(text);
  };
  await fails(["put", "--scope", "operator", "--title", "t"], "needs --body");
  await fails(["put", "--scope", "everyone", "--title", "t", "--body", "b"], "invalid memory scope");
  await fails(["put", "--scope", "operator", "--title", "t", "--body", "b", "--trust", "inferred"], "source ref");
  await fails(["put", "--scope", "operator", "--title", "t", "--body", "b", "--bogus"], "unknown option");
  await fails(["get"], "one memory id");
  await fails(["get", "mem_missing"], "not found");
  await fails(["search"], "needs a query");
  await fails(["frobnicate"], "unknown memory action");
  expect(await run(["--help"], false)).toContain("scout memory put --scope <scope>");
});
