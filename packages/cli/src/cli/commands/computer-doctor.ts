import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type {
  BrowserAdapterHealth,
  ComputerDoctorReport,
  ComputerPermissionNeed,
  ComputerStatus,
} from "@openscout/protocol";
import {
  ALL_COMPUTER_PERMISSION_NEEDS,
  buildComputerSetupUrl,
  buildComputerWaitCommand,
  callComputerAgent,
  createDefaultBrowserRouter,
  detectMissingComputerPermissions,
  normalizeComputerGrantState,
  normalizeComputerPermissionNeeds,
  type BrowserRouter,
  type ComputerAgentCall,
  type ScoutComputerClient,
} from "@openscout/runtime";

export const SCOUT_COMPUTER_HELPER_RELATIVE = "Contents/Library/LoginItems/ScoutComputer.app";

export const DEFAULT_SCOUT_APP_CANDIDATES = (home = homedir()): string[] => [
  "/Applications/Scout Desktop.app",
  "/Applications/Scout.app",
  join(home, "Applications", "Scout Desktop.app"),
  join(home, "Applications", "Scout.app"),
];

export type ComputerDoctorAppLocation = {
  appInstalled: boolean;
  appPath: string | null;
  helperPath: string | null;
};

export function findInstalledScoutComputerApp(options: {
  explicitAppPath?: string;
  home?: string;
  exists?: (path: string) => boolean;
} = {}): ComputerDoctorAppLocation {
  const exists = options.exists ?? existsSync;
  const candidates = [
    ...(options.explicitAppPath ? [options.explicitAppPath] : []),
    ...DEFAULT_SCOUT_APP_CANDIDATES(options.home),
  ];
  let firstAppOnly: string | null = null;
  for (const candidate of candidates) {
    if (!exists(candidate)) continue;
    const helper = join(candidate, SCOUT_COMPUTER_HELPER_RELATIVE);
    if (exists(helper)) {
      return { appInstalled: true, appPath: candidate, helperPath: helper };
    }
    firstAppOnly ??= candidate;
  }
  if (firstAppOnly) {
    return { appInstalled: true, appPath: firstAppOnly, helperPath: null };
  }
  return { appInstalled: false, appPath: null, helperPath: null };
}

export function parseComputerDoctorNeeds(raw: string | undefined): ComputerPermissionNeed[] {
  if (raw === undefined) return [...ALL_COMPUTER_PERMISSION_NEEDS];
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === "none") return [];
  const parts = trimmed.split(",").map((part) => part.trim()).filter(Boolean);
  const parsed = normalizeComputerPermissionNeeds(parts);
  if (parsed.length !== parts.length) {
    throw new Error(`Invalid --need value "${raw}". Use accessibility, screen_recording, or none.`);
  }
  return parsed;
}

export type ComputerDoctorDeps = {
  client: ScoutComputerClient;
  agentCall?: ComputerAgentCall;
  browserRouter?: Pick<BrowserRouter, "health">;
  exists?: (path: string) => boolean;
  explicitAppPath?: string;
  home?: string;
  openUrl?: (url: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

export function defaultOpenExternalUrl(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/open", [url], (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function summarizeBrowserHealth(adapters: readonly BrowserAdapterHealth[]) {
  const byId = new Map(adapters.map((adapter) => [adapter.id, Boolean(adapter.available)]));
  const native = byId.get("scout-native") ?? false;
  const companion = byId.get("scout-companion") ?? false;
  const safari = byId.get("scout-safari") ?? false;
  return {
    ready: native || companion || safari,
    native,
    companion,
    safari,
  };
}

export async function inspectComputerDoctor(
  deps: ComputerDoctorDeps,
  options: {
    needed?: readonly ComputerPermissionNeed[];
    reason?: string;
  } = {},
): Promise<ComputerDoctorReport> {
  const needed = options.needed ? normalizeComputerPermissionNeeds(options.needed) : [...ALL_COMPUTER_PERMISSION_NEEDS];
  const location = findInstalledScoutComputerApp({
    explicitAppPath: deps.explicitAppPath,
    home: deps.home,
    exists: deps.exists,
  });

  const browserRouter = deps.browserRouter ?? createDefaultBrowserRouter();
  const [runtimeStatus, browserHealth]: [ComputerStatus, BrowserAdapterHealth[]] = await Promise.all([
    deps.client.status().catch((): ComputerStatus => ({
      source: "scout-computer",
      available: false,
      agentConnected: false,
      driveState: "disconnected",
      activeLeaseId: null,
      reason: "Could not reach Scout Computer status.",
    })),
    browserRouter.health().catch(() => [] as BrowserAdapterHealth[]),
  ]);

  // If the local Scout runtime is stopped or predates leased computer-use routes,
  // still probe ScoutComputerAgent directly so doctor reports real agent & TCC state.
  let status = runtimeStatus;
  if (!status.agentConnected) {
    const directCall = deps.agentCall ?? callComputerAgent;
    const direct = await directCall("permissions.snapshot", {}, { timeoutMs: 2_000 }).catch(() => ({ ok: false as const, result: undefined }));
    if (direct.ok && direct.result) {
      status = {
        ...status,
        agentConnected: true,
        permissions: {
          ...(typeof direct.result.accessibility === "string" ? { accessibility: direct.result.accessibility } : {}),
          ...(typeof direct.result.screenRecording === "string" ? { screenRecording: direct.result.screenRecording } : {}),
          notes: ["source=agent-direct"],
        },
      };
    }
  }

  const accessibility = normalizeComputerGrantState(status.permissions?.accessibility);
  const screenRecording = normalizeComputerGrantState(status.permissions?.screenRecording);
  const browser = summarizeBrowserHealth(browserHealth);
  const missing = detectMissingComputerPermissions(status, needed);

  const desktopNeeded = needed.length > 0;
  const ready = desktopNeeded
    ? Boolean(status.available && status.agentConnected && missing.length === 0)
    : browser.ready;

  let reason: string | undefined;
  if (!ready) {
    if (!desktopNeeded && !browser.ready) {
      reason = "No real browser adapter is available (install Chrome or enable Scout Browser Companion).";
    } else if (!location.appInstalled) {
      reason = "Scout Desktop is not installed. Run `scout install computer` first.";
    } else if (!status.agentConnected) {
      reason = status.reason ?? "Scout Computer agent is not connected yet.";
    } else if (missing.length > 0) {
      reason = `Missing macOS permissions: ${missing.join(", ")}.`;
    } else if (!status.available) {
      reason = "Scout Computer agent and permissions are granted, but the local Scout runtime is not serving leased computer-use routes yet (start or update the Scout runtime).";
    }
  }

  const setupUrl = !ready && missing.length > 0
    ? buildComputerSetupUrl(missing, options.reason ?? reason)
    : null;
  const waitCommand = !ready && missing.length > 0
    ? buildComputerWaitCommand(missing)
    : null;

  return {
    ready,
    appInstalled: location.appInstalled,
    appPath: location.appPath,
    helperPath: location.helperPath,
    agentConnected: Boolean(status.agentConnected),
    leasedHost: Boolean(status.available),
    permissions: {
      accessibility,
      screenRecording,
    },
    browser,
    needed,
    missing,
    setupUrl,
    waitCommand,
    ...(reason ? { reason } : {}),
  };
}

export async function runComputerDoctor(
  deps: ComputerDoctorDeps,
  options: {
    needed?: readonly ComputerPermissionNeed[];
    wait?: boolean;
    timeoutMs?: number;
    intervalMs?: number;
    openSetup?: boolean;
    reason?: string;
  } = {},
): Promise<ComputerDoctorReport> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const openUrl = deps.openUrl ?? defaultOpenExternalUrl;
  const intervalMs = Math.max(50, options.intervalMs ?? 1_000);
  const timeoutMs = Math.max(0, options.timeoutMs ?? 120_000);

  let report = await inspectComputerDoctor(deps, {
    needed: options.needed,
    reason: options.reason,
  });

  if (!report.ready && options.openSetup && report.setupUrl) {
    await openUrl(report.setupUrl).catch(() => {});
  }

  if (!options.wait || report.ready) {
    return report;
  }

  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    const remaining = deadline - now();
    if (remaining <= 0) break;
    await sleep(Math.min(intervalMs, remaining));
    report = await inspectComputerDoctor(deps, {
      needed: options.needed,
      reason: options.reason,
    });
    if (report.ready) return report;
  }
  return report;
}

export function renderComputerDoctorReport(report: ComputerDoctorReport): string {
  return [
    `ready: ${report.ready ? "yes" : "no"}`,
    `app: ${report.appInstalled ? report.appPath ?? "installed" : "not installed"}`,
    `agent: ${report.agentConnected ? (report.leasedHost ? "connected (leased)" : "connected") : "offline"}`,
    `accessibility: ${report.permissions.accessibility}`,
    `screenRecording: ${report.permissions.screenRecording}`,
    `browser: ${report.browser.ready ? "ready" : "unavailable"} (native=${report.browser.native ? "yes" : "no"}, companion=${report.browser.companion ? "yes" : "no"}, safari=${report.browser.safari ? "yes" : "no"})`,
    report.missing.length > 0 ? `missing: ${report.missing.join(", ")}` : null,
    report.setupUrl ? `setupUrl: ${report.setupUrl}` : null,
    report.waitCommand ? `wait: ${report.waitCommand}` : null,
    report.reason ? `note: ${report.reason}` : null,
  ].filter(Boolean).join("\n");
}
