import { describe, expect, test } from "bun:test";
import type { ComputerReceipt, ComputerStatus } from "@openscout/protocol";

import {
  attachComputerSetupGuidance,
  buildComputerSetupGuidance,
  buildComputerSetupUrl,
  buildComputerWaitCommand,
  detectMissingComputerPermissions,
  inferComputerPermissionNeedsFromFailure,
} from "./setup-guidance.ts";

describe("Scout Computer setup guidance", () => {
  test("builds canonical setupUrl and waitCommand in stable order", () => {
    expect(buildComputerSetupUrl(["screen_recording", "accessibility"])).toBe(
      "scout-computer://setup?need=accessibility%2Cscreen_recording",
    );
    expect(buildComputerSetupUrl(["screen_recording"], "Take a window screenshot")).toBe(
      "scout-computer://setup?need=screen_recording&reason=Take+a+window+screenshot",
    );
    expect(buildComputerWaitCommand(["screen_recording"])).toBe(
      "scout computer doctor --wait --need screen_recording --json",
    );
  });

  test("detects missing permissions from agent status", () => {
    const partial: ComputerStatus = {
      source: "scout-computer",
      available: true,
      agentConnected: true,
      permissions: { accessibility: "granted", screenRecording: "denied" },
    };
    expect(detectMissingComputerPermissions(partial)).toEqual(["screen_recording"]);
    expect(detectMissingComputerPermissions(partial, ["accessibility"])).toEqual([]);
  });

  test("infers TCC permission needs only for permission errors, not lease refusals", () => {
    expect(inferComputerPermissionNeedsFromFailure("screenshot", "Screen Recording permission denied")).toEqual([
      "screen_recording",
    ]);
    expect(inferComputerPermissionNeedsFromFailure("inspect", "Accessibility access not trusted")).toEqual([
      "accessibility",
    ]);
    expect(
      inferComputerPermissionNeedsFromFailure("screenshot", "No lease", { code: "scoped_lease_required" }),
    ).toEqual([]);
    expect(
      inferComputerPermissionNeedsFromFailure("click", "Waiting for consent", { code: "lease_pending" }),
    ).toEqual([]);
  });

  test("attaches setup guidance to permission-failed receipts and leaves ok receipts untouched", () => {
    const failed: ComputerReceipt = {
      source: "scout-computer",
      ok: false,
      action: "screenshot",
      error: "Screen Recording permission is required to capture windows.",
      at: 1,
    };
    const enriched = attachComputerSetupGuidance(failed);
    expect(enriched.setup).toEqual(
      buildComputerSetupGuidance(["screen_recording"], failed.error)!,
    );

    const ok: ComputerReceipt = { source: "scout-computer", ok: true, action: "screenshot", at: 1 };
    expect(attachComputerSetupGuidance(ok)).toBe(ok);
  });
});
