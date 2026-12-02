import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  enableScoutCapability,
  hasScoutCapability,
  readScoutCapabilities,
  scoutCapabilitiesPath,
} from "./capabilities.ts";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "scout-capabilities-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Scout capabilities profile", () => {
  test("starts empty when no capabilities file exists", () => {
    const home = makeTempHome();
    const record = readScoutCapabilities(home);
    expect(record).toEqual({ schema: 1, capabilities: [], updatedAt: 0 });
    expect(hasScoutCapability("computer", home)).toBe(false);
    expect(scoutCapabilitiesPath(home)).toBe(join(home, "capabilities.json"));
  });

  test("records surgical capabilities idempotently without enabling dormant ones", () => {
    const home = makeTempHome();
    const first = enableScoutCapability("computer", {
      openscoutHome: home,
      appPath: "/Applications/Scout Desktop.app",
      version: "0.7.0",
      now: 1_700_000_000_000,
    });
    expect(first).toEqual({
      schema: 1,
      capabilities: ["computer"],
      updatedAt: 1_700_000_000_000,
      appPath: "/Applications/Scout Desktop.app",
      version: "0.7.0",
    });
    expect(hasScoutCapability("computer", home)).toBe(true);
    expect(hasScoutCapability("desk", home)).toBe(false);

    const second = enableScoutCapability("desk", { openscoutHome: home, now: 1_700_000_000_500 });
    expect(second.capabilities).toEqual(["computer", "desk"]);
    expect(second.appPath).toBe("/Applications/Scout Desktop.app");
    expect(hasScoutCapability("desk", home)).toBe(true);
  });

  test("enabling full implies every capability", () => {
    const home = makeTempHome();
    enableScoutCapability("full", { openscoutHome: home, now: 1_700_000_001_000 });
    expect(hasScoutCapability("computer", home)).toBe(true);
    expect(hasScoutCapability("desk", home)).toBe(true);
    expect(hasScoutCapability("full", home)).toBe(true);
  });
});
