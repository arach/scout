import { describe, expect, test } from "bun:test";
import type { BrowserAdapterHealth, ComputerStatus } from "@openscout/protocol";
import type { ScoutComputerClient } from "@openscout/runtime";

import type { ScoutCommandContext } from "../context.ts";
import { runComputerCommand } from "./computer.ts";
import {
  findInstalledScoutComputerApp,
  parseComputerDoctorNeeds,
  runComputerDoctor,
} from "./computer-doctor.ts";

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

function fakeBrowserRouter(adapters: BrowserAdapterHealth[]) {
  return {
    async health() {
      return adapters;
    },
  };
}

function captureContext(mode: "json" | "plain" = "json") {
  let jsonValue: unknown;
  let plainText = "";
  const context: ScoutCommandContext = {
    cwd: "/tmp",
    env: {},
    stdinIsTTY: false,
    stdoutIsTTY: false,
    stderr: () => {},
    output: {
      mode,
      writeText(text: string) { plainText += text; },
      writeValue(value: unknown, render: () => string) {
        jsonValue = value;
        if (mode === "plain") plainText += render();
      },
    },
  } as unknown as ScoutCommandContext;
  return { context, getJson: () => jsonValue, getText: () => plainText };
}

describe("scout computer doctor", () => {
  test("finds canonical Scout Desktop.app and nested ScoutComputer.app helper", () => {
    const present = new Set([
      "/Applications/Scout Desktop.app",
      "/Applications/Scout Desktop.app/Contents/Library/LoginItems/ScoutComputer.app",
    ]);
    expect(findInstalledScoutComputerApp({ exists: (p) => present.has(p) })).toEqual({
      appInstalled: true,
      appPath: "/Applications/Scout Desktop.app",
      helperPath: "/Applications/Scout Desktop.app/Contents/Library/LoginItems/ScoutComputer.app",
    });
  });

  test("parses --need flags cleanly including browser-only none", () => {
    expect(parseComputerDoctorNeeds(undefined)).toEqual(["accessibility", "screen_recording"]);
    expect(parseComputerDoctorNeeds("none")).toEqual([]);
    expect(parseComputerDoctorNeeds("screen_recording")).toEqual(["screen_recording"]);
    expect(() => parseComputerDoctorNeeds("microphone")).toThrow(/Invalid --need/);
  });

  test("reports missing permissions with setupUrl and waitCommand, and opens setup when requested", async () => {
    const opened: string[] = [];
    const report = await runComputerDoctor(
      {
        client: fakeClient([
          {
            source: "scout-computer",
            available: true,
            agentConnected: true,
            permissions: { accessibility: "granted", screenRecording: "denied" },
          },
        ]),
        browserRouter: fakeBrowserRouter([
          { id: "scout-native", available: true, mode: "managed" },
          { id: "scout-companion", available: false, mode: "companion" },
          { id: "scout-safari", available: false, mode: "regular" },
        ]),
        exists: (p) => p.startsWith("/Applications/Scout Desktop.app"),
        openUrl: async (url) => { opened.push(url); },
      },
      { openSetup: true },
    );

    expect(report.ready).toBe(false);
    expect(report.browser).toEqual({ ready: true, native: true, companion: false, safari: false });
    expect(report.missing).toEqual(["screen_recording"]);
    expect(report.setupUrl).toContain("scout-computer://setup?need=screen_recording");
    expect(report.waitCommand).toBe("scout computer doctor --wait --need screen_recording --json");
    expect(opened).toEqual([report.setupUrl!]);
  });

  test("--wait polls until missing permissions flip to granted", async () => {
    let clock = 0;
    const sleeps: number[] = [];
    const { context, getJson } = captureContext("json");

    await runComputerCommand(
      context,
      ["doctor", "--wait", "--timeout", "10", "--json"],
      fakeClient([
        {
          source: "scout-computer",
          available: true,
          agentConnected: true,
          permissions: { accessibility: "denied", screenRecording: "denied" },
        },
        {
          source: "scout-computer",
          available: true,
          agentConnected: true,
          permissions: { accessibility: "granted", screenRecording: "granted" },
        },
      ]),
      undefined,
      {
        browserRouter: fakeBrowserRouter([{ id: "scout-native", available: true, mode: "managed" }]),
        exists: (p) => p.startsWith("/Applications/Scout Desktop.app"),
        now: () => clock,
        sleep: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
      },
    );

    expect(sleeps.length).toBe(1);
    expect(getJson()).toMatchObject({
      ready: true,
      missing: [],
      setupUrl: null,
      waitCommand: null,
      permissions: { accessibility: "granted", screenRecording: "granted" },
    });
  });

  test("supports Tier 0 browser-only readiness via --need none", async () => {
    const { context, getJson } = captureContext("json");
    await runComputerCommand(
      context,
      ["doctor", "--need", "none", "--json"],
      fakeClient([
        {
          source: "scout-computer",
          available: false,
          agentConnected: false,
          permissions: { accessibility: "denied", screenRecording: "denied" },
        },
      ]),
      undefined,
      {
        browserRouter: fakeBrowserRouter([{ id: "scout-native", available: true, mode: "managed" }]),
        exists: () => false,
      },
    );

    expect(getJson()).toMatchObject({
      ready: true,
      needed: [],
      missing: [],
      browser: { ready: true, native: true },
    });
  });
});
