import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ScopedMemoryStore } from "@openscout/runtime";

import { createScoutMcpServer } from "./scout-mcp.ts";
import { registerMemoryTools } from "./memory-tools.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function dbPath() {
  const root = mkdtempSync(join(tmpdir(), "scout-memory-mcp-"));
  roots.push(root);
  return join(root, "memory.sqlite");
}

async function withClient<T>(server: McpServer, run: (client: Client) => Promise<T>) {
  const client = new Client({ name: "memory-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(b), client.connect(a)]);
    return await run(client);
  } finally { await client.close(); await server.close(); }
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ text: string }>)[0]!.text;
  return { isError: result.isError === true, value: JSON.parse(text) };
}

function memoryServer(path: string) {
  const server = new McpServer({ name: "memory", version: "1" });
  registerMemoryTools(server, { openStore: () => new ScopedMemoryStore({ path, mirrorDirectory: null }) });
  return server;
}

test("memory tools put, search, supersede, get and forget", () => withClient(memoryServer(dbPath()), async client => {
  const put = await call(client, "memory_put", {
    scope: "project:openscout", title: "Core pin", body: "Releases build against the exact core pin.",
    tags: ["release"], sourceRef: "commit:abc123", trust: "receipt", pinned: true,
  });
  expect(put.isError).toBe(false);
  const id = put.value.entry.id as string;
  expect(put.value.entry).toMatchObject({ trust: "receipt", pinned: true, status: "active" });

  const found = await call(client, "memory_search", { query: "core pin", scope: "project:openscout" });
  expect(found.value.hits.map((hit: { id: string }) => hit.id)).toEqual([id]);

  const next = await call(client, "memory_supersede", { id, title: "Core pin", body: "Releases use the pinned core tag.", sourceRef: "pr:42", trust: "receipt" });
  expect(next.value).toMatchObject({ superseded: id, entry: { supersedes: id, pinned: true } });
  expect((await call(client, "memory_search", { query: "exact" })).value.hits).toEqual([]);
  expect((await call(client, "memory_search", { query: "exact", includeSuperseded: true })).value.hits.length).toBe(1);
  expect((await call(client, "memory_get", { id })).value.entry.status).toBe("superseded");

  const forgotten = await call(client, "memory_forget", { id: next.value.entry.id });
  expect(forgotten.value.entry.status).toBe("forgotten");
  expect((await call(client, "memory_search", { query: "pinned" })).value.hits).toEqual([]);
}));

test("agent writes default to inferred and must cite a source", () => withClient(memoryServer(dbPath()), async client => {
  const bare = await call(client, "memory_put", { scope: "operator", title: "Guess", body: "Operator likes tabs." });
  expect(bare).toMatchObject({ isError: true, value: { ok: false, code: "untrusted" } });
  const pinned = await call(client, "memory_put", { scope: "operator", title: "Guess", body: "Likes tabs.", sourceRef: "flight:1", pinned: true });
  expect(pinned).toMatchObject({ isError: true, value: { code: "untrusted" } });
  const ok = await call(client, "memory_put", { scope: "operator", title: "Guess", body: "Likes tabs.", sourceRef: "flight:1" });
  expect(ok.value.entry.trust).toBe("inferred");
  expect((await call(client, "memory_put", { scope: "bogus", title: "t", body: "b", trust: "explicit" })).value.code).toBe("invalid_input");
  expect((await call(client, "memory_get", { id: "mem_missing" })).value.code).toBe("not_found");
}));

test("the Scout MCP server exposes memory tools in the memory profile only", async () => {
  const names = (env: NodeJS.ProcessEnv) => withClient(createScoutMcpServer({ defaultCurrentDirectory: "/tmp", env }),
    async client => (await client.listTools()).tools.map(tool => tool.name).filter(name => name.startsWith("memory_")).sort());
  expect(await names({})).toEqual([]);
  expect(await names({ OPENSCOUT_MCP_PROFILE: "memory" }))
    .toEqual(["memory_forget", "memory_get", "memory_put", "memory_search", "memory_supersede"]);
  const path = dbPath();
  await withClient(createScoutMcpServer({ defaultCurrentDirectory: "/tmp", env: { OPENSCOUT_MCP_PROFILE: "memory", OPENSCOUT_MEMORY_DB: path } }), async client => {
    const put = await call(client, "memory_put", { scope: "operator", title: "Shell", body: "Uses zsh.", trust: "explicit" });
    expect(put.value.entry.sourceRef).toBe("operator");
  });
  const store = new ScopedMemoryStore({ path, mirrorDirectory: null });
  try { expect(store.search("zsh").length).toBe(1); } finally { store.close(); }
});
