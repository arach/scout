import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ComputerStatus } from "@openscout/protocol";
import { readScoutCapabilities, type ScoutComputerClient } from "@openscout/runtime";

import type { ScoutCommandContext } from "../context.ts";
import { runInstallComputerCommand } from "./install-capability.ts";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "scout-install-computer-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function fakeClient(statuses: ComputerStatus[]): ScoutComputerClient {
  let index = 0;
  return {
    async status() {
      const next = statuses[Math.min(index, statuses.length - 1)]!;
      index += 1;
      return next;
    },
    async driveStatus() { return { connected: true, state: "idle", leases: [] }; },
    async driveBegin() { throw new Error("unused"); },
    async driveRelease() { throw new Error("unused"); },
    async driveNote() { throw new Error("unused"); },
    async layerStatus() { return { active: false }; },
    async layerOpen() { throw new Error("unused"); },
    async layerShare() { throw new Error("unused"); },
    async layerPlace() { throw new Error("unused"); },
    async layerClose() { throw new Error("unused"); },
    async layerSnapshot() { throw new Error("unused"); },
    async layerPip() { throw new Error("unused"); },
    async listWindows() { throw new Error("unused"); },
    async screenshot() { throw new Error("unused"); },
    async focus() { throw new Error("unused"); },
    async inspect() { throw new Error("unused"); },
    async act() { throw new Error("unused"); },
  };
}

function captureContext() {
  let value: unknown;
  const context: ScoutCommandContext = {
    cwd: "/tmp",
    env: {},
    stdinIsTTY: false,
    stdoutIsTTY: false,
    stderr: () => {},
    output: {
      mode: "json",
      writeText() {},
      writeValue(v: unknown) { value = v; },
    },
  } as unknown as ScoutCommandContext;
  return { context, getValue: () => value };
}

describe("scout install computer", () => {
  test("installs base bundle dormant, records computer capability, wires scoped MCP, starts only helper, and returns setupUrl", async () => {
    const home = makeTempHome();
    let baseInstalled = false;
    let baseInstallCalls = 0;
    const startedHelpers: string[] = [];
    const openedUrls: string[] = [];
    let mcpHostsArg: string[] = [];

    const appPath = "/Applications/Scout Desktop.app";
    const helperPath = `${appPath}/Contents/Library/LoginItems/ScoutComputer.app`;

    const { context, getValue } = captureContext();
    const result = await runInstallComputerCommand(
      context,
      ["--host", "claude,codex", "--json"],
      {
        openscoutHome: home,
        installBaseApp: async () => {
          baseInstallCalls += 1;
          baseInstalled = true;
        },
        installMcp: ({ hosts }) => {
          mcpHostsArg = hosts;
          return hosts.map((host) => ({ host, status: "installed", detail: `Installed computer profile for ${host}` }));
        },
        startHelper: async (path) => {
          startedHelpers.push(path);
        },
        client: fakeClient([
          // Before helper start
          { source: "scout-computer", available: false, agentConnected: false },
          // After helper start, waiting for operator TCC approval
          {
            source: "scout-computer",
            available: true,
            agentConnected: true,
            permissions: { accessibility: "denied", screenRecording: "denied" },
          },
        ]),
        doctor: {
          exists: (p) => baseInstalled && (p === appPath || p === helperPath),
          browserRouter: {
            async health() {
              return [{ id: "scout-native", available: true, mode: "managed" }];
            },
          },
          openUrl: async (url) => { openedUrls.push(url); },
        },
      },
    );

    expect(baseInstallCalls).toBe(1);
    expect(mcpHostsArg).toEqual(["claude", "codex"]);
    expect(startedHelpers).toEqual([helperPath]);
    expect(readScoutCapabilities(home).capabilities).toEqual(["computer"]);
    expect(result.ready).toBe(false);
    expect(result.app).toEqual({ status: "installed", bundlePath: appPath, helperPath });
    expect(result.doctor.browser.native).toBe(true);
    expect(result.missing).toEqual(["accessibility", "screen_recording"]);
    expect(result.setupUrl).toContain("scout-computer://setup?need=accessibility%2Cscreen_recording");
    expect(result.waitCommand).toBe("scout computer doctor --wait --need accessibility,screen_recording --json");
    expect(openedUrls).toEqual([result.setupUrl!]);
    expect(getValue()).toEqual(result);
  });

  test("--check performs zero mutations and skips app install, MCP writes, and helper launch", async () => {
    const home = makeTempHome();
    let mutated = false;
    const { context } = captureContext();

    const result = await runInstallComputerCommand(
      context,
      ["--check", "--json"],
      {
        openscoutHome: home,
        installBaseApp: async () => { mutated = true; },
        installMcp: () => { mutated = true; return []; },
        startHelper: async () => { mutated = true; },
        client: fakeClient([
          {
            source: "scout-computer",
            available: true,
            agentConnected: true,
            permissions: { accessibility: "granted", screenRecording: "granted" },
          },
        ]),
        doctor: {
          exists: (p) => p.startsWith("/Applications/Scout Desktop.app"),
          browserRouter: {
            async health() {
              return [{ id: "scout-native", available: true, mode: "managed" }];
            },
          },
        },
      },
    );

    expect(mutated).toBe(false);
    expect(readScoutCapabilities(home).capabilities).toEqual([]);
    expect(result.check).toBe(true);
    expect(result.ready).toBe(true);
    expect(result.mcp.skipped).toBe(true);
  });

  test("--no-open suppresses launching the permissions sheet when permissions are missing", async () => {
    const home = makeTempHome();
    const openedUrls: string[] = [];
    const { context } = captureContext();

    const result = await runInstallComputerCommand(
      context,
      ["--no-open", "--no-mcp"],
      {
        openscoutHome: home,
        client: fakeClient([
          {
            source: "scout-computer",
            available: true,
            agentConnected: true,
            permissions: { accessibility: "denied", screenRecording: "denied" },
          },
        ]),
        doctor: {
          exists: (p) => p.startsWith("/Applications/Scout Desktop.app"),
          browserRouter: {
            async health() {
              return [{ id: "scout-native", available: true, mode: "managed" }];
            },
          },
          openUrl: async (url) => { openedUrls.push(url); },
        },
      },
    );

    expect(result.ready).toBe(false);
    expect(result.setupUrl).toContain("scout-computer://setup?need=accessibility%2Cscreen_recording");
    expect(openedUrls).toEqual([]);
  });
});
