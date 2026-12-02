import { execFile } from "node:child_process";

import type { ComputerDoctorReport, ComputerPermissionNeed } from "@openscout/protocol";
import {
  createScoutComputerClient,
  enableScoutCapability,
  readScoutCapabilities,
  type ScoutComputerClient,
} from "@openscout/runtime";

import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { resolveLocalMcpProfile } from "../../mcp/local-tool-profile.ts";
import {
  findInstalledScoutComputerApp,
  renderComputerDoctorReport,
  runComputerDoctor,
  type ComputerDoctorDeps,
} from "./computer-doctor.ts";
import {
  installScoutMcpForHosts,
  type ScoutMcpInstallHost,
} from "./mcp-install.ts";

const SUPPORTED_MCP_HOSTS: readonly ScoutMcpInstallHost[] = ["codex", "claude", "zed", "antigravity"];

export const INSTALL_COMPUTER_HELP = `scout install computer — Install and verify only Scout Computer (browser + desktop)

Usage:
  scout install computer [--check] [--force] [--no-open] [--wait] [--timeout <seconds>]
                         [--host <codex|claude|zed|antigravity>] [--no-mcp] [--version <tag>] [--json]

Installs or reuses the signed Scout app bundle, records the computer capability,
registers the scoped "computer" MCP profile for detected coding harnesses, starts
only the nested ScoutComputer helper (leaving the main Scout workspace dormant),
and opens the Scout Computer permissions sheet automatically if macOS permissions
are missing.`;

export type ScoutInstallComputerOptions = {
  check: boolean;
  force: boolean;
  openSetup: boolean;
  wait: boolean;
  timeoutMs?: number;
  noMcp: boolean;
  hosts: ScoutMcpInstallHost[];
  version: string | null;
};

export type ScoutCapabilityInstallResult = {
  action: "install-capability";
  capability: "computer";
  check: boolean;
  ready: boolean;
  app: {
    status: "already-installed" | "installed" | "missing";
    bundlePath: string | null;
    helperPath: string | null;
  };
  mcp: {
    skipped: boolean;
    profile: string;
    hosts: Array<{ host: string; status: string; detail: string }>;
  };
  helperStarted: boolean;
  doctor: ComputerDoctorReport;
  missing: ComputerPermissionNeed[];
  setupUrl: string | null;
  waitCommand: string | null;
  message: string;
};

export type InstallComputerDeps = {
  installBaseApp?: (options: { force: boolean; version: string | null }) => Promise<void>;
  startHelper?: (helperPath: string) => Promise<void>;
  installMcp?: (input: {
    hosts: ScoutMcpInstallHost[];
    force: boolean;
    dryRun: boolean;
  }) => Array<{ host: string; status: string; detail: string }>;
  openscoutHome?: string;
  client?: ScoutComputerClient;
  createClient?: () => ScoutComputerClient;
  doctor?: Partial<Omit<ComputerDoctorDeps, "client">>;
};

export function parseInstallComputerArgs(args: string[]): ScoutInstallComputerOptions {
  const options: ScoutInstallComputerOptions = {
    check: false,
    force: false,
    openSetup: true,
    wait: false,
    noMcp: false,
    hosts: [],
    version: null,
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--json") continue;
    if (arg === "--check" || arg === "check") { options.check = true; continue; }
    if (arg === "--force" || arg === "-f") { options.force = true; continue; }
    if (arg === "--open") { options.openSetup = true; continue; }
    if (arg === "--no-open") { options.openSetup = false; continue; }
    if (arg === "--wait") { options.wait = true; continue; }
    if (arg === "--no-mcp") { options.noMcp = true; continue; }
    if (arg === "--timeout" || arg.startsWith("--timeout=")) {
      const raw = arg === "--timeout" ? args[++i] : arg.slice("--timeout=".length);
      const seconds = Number(raw);
      if (!raw || !Number.isFinite(seconds) || seconds < 0) {
        throw new ScoutCliError("--timeout must be a non-negative number of seconds");
      }
      options.timeoutMs = seconds * 1_000;
      continue;
    }
    if (arg === "--version" || arg === "--tag" || arg.startsWith("--version=") || arg.startsWith("--tag=")) {
      const eq = arg.indexOf("=");
      const value = eq >= 0 ? arg.slice(eq + 1) : args[++i];
      if (!value || value.startsWith("-")) {
        throw new ScoutCliError(`${arg} requires a release tag (e.g. --version v0.6.0)`);
      }
      options.version = value;
      continue;
    }
    if (arg === "--host" || arg.startsWith("--host=")) {
      const raw = arg === "--host" ? args[++i] : arg.slice("--host=".length);
      if (!raw) throw new ScoutCliError("--host requires one or more hosts: codex, claude, zed, antigravity");
      for (const host of raw.split(",").map((item) => item.trim().toLowerCase()).filter(Boolean)) {
        if (!SUPPORTED_MCP_HOSTS.includes(host as ScoutMcpInstallHost)) {
          throw new ScoutCliError(`Unknown --host "${host}". Use: ${SUPPORTED_MCP_HOSTS.join(", ")}.`);
        }
        options.hosts.push(host as ScoutMcpInstallHost);
      }
      continue;
    }
    throw new ScoutCliError(`unknown option for install computer: ${arg} (try: scout install computer --help)`);
  }

  return options;
}

function defaultStartComputerHelper(helperPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/open", ["-n", "-g", helperPath, "--args", "agent"], (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function renderInstallComputerResult(result: ScoutCapabilityInstallResult): string {
  return [
    result.message,
    "",
    renderComputerDoctorReport(result.doctor),
  ].join("\n");
}

export async function runInstallComputerCommand(
  context: ScoutCommandContext,
  args: string[],
  deps: InstallComputerDeps = {},
): Promise<ScoutCapabilityInstallResult> {
  if (args.includes("--help") || args.includes("-h") || args[0] === "help") {
    context.output.writeText(INSTALL_COMPUTER_HELP);
    return {
      action: "install-capability",
      capability: "computer",
      check: true,
      ready: false,
      app: { status: "missing", bundlePath: null, helperPath: null },
      mcp: { skipped: true, profile: "computer", hosts: [] },
      helperStarted: false,
      doctor: {
        ready: false,
        appInstalled: false,
        appPath: null,
        helperPath: null,
        agentConnected: false,
        leasedHost: false,
        permissions: { accessibility: "unknown", screenRecording: "unknown" },
        browser: { ready: false, native: false, companion: false, safari: false },
        needed: ["accessibility", "screen_recording"],
        missing: ["accessibility", "screen_recording"],
        setupUrl: null,
        waitCommand: null,
      },
      missing: [],
      setupUrl: null,
      waitCommand: null,
      message: INSTALL_COMPUTER_HELP,
    };
  }

  const options = parseInstallComputerArgs(args);
  const explicitAppPath = deps.doctor?.explicitAppPath ?? (context.env.SCOUT_APP_PATH?.trim() || undefined);
  const exists = deps.doctor?.exists;
  const home = deps.doctor?.home;

  let location = findInstalledScoutComputerApp({ explicitAppPath, home, exists });
  let appStatus: ScoutCapabilityInstallResult["app"]["status"] = location.appInstalled
    ? "already-installed"
    : "missing";

  if (!options.check && (!location.appInstalled || options.force)) {
    if (deps.installBaseApp) {
      await deps.installBaseApp({ force: options.force, version: options.version });
    } else {
      const { runInstallCommand } = await import("./install.ts");
      const baseArgs = [
        "--no-restart",
        ...(options.force ? ["--force"] : []),
        ...(options.version ? ["--version", options.version] : []),
      ];
      await runInstallCommand(context, baseArgs);
    }
    location = findInstalledScoutComputerApp({ explicitAppPath, home, exists });
    appStatus = location.appInstalled ? "installed" : "missing";
  }

  if (!options.check) {
    enableScoutCapability("computer", {
      ...(deps.openscoutHome ? { openscoutHome: deps.openscoutHome } : {}),
      ...(location.appPath ? { appPath: location.appPath } : {}),
    });
  } else if (deps.openscoutHome) {
    readScoutCapabilities(deps.openscoutHome);
  }

  const targetHosts = options.hosts.length > 0 ? [...new Set(options.hosts)] : [...SUPPORTED_MCP_HOSTS];
  const mcpSkipped = options.noMcp || options.check;
  const mcpHosts = mcpSkipped
    ? []
    : deps.installMcp
      ? deps.installMcp({ hosts: targetHosts, force: options.force, dryRun: false })
      : installScoutMcpForHosts({
          profile: resolveLocalMcpProfile("computer"),
          env: context.env,
          hosts: targetHosts,
          force: options.force,
          dryRun: false,
          context,
        });

  const ownedClient = deps.client ? null : (deps.createClient ?? createScoutComputerClient)();
  const client = deps.client ?? ownedClient!;

  try {
    let helperStarted = false;
    if (!options.check && location.helperPath) {
      const initial = await client.status().catch(() => null);
      if (!initial?.agentConnected) {
        const startHelper = deps.startHelper ?? defaultStartComputerHelper;
        await startHelper(location.helperPath).catch(() => {});
        helperStarted = true;
      }
    }

    const doctor = await runComputerDoctor(
      {
        client,
        explicitAppPath,
        ...deps.doctor,
      },
      {
        openSetup: !options.check && options.openSetup,
        wait: options.wait,
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      },
    );

    const message = doctor.ready
      ? "Scout Computer is installed and ready."
      : doctor.setupUrl
        ? `Scout Computer is installed; operator permission approval is needed (${doctor.missing.join(", ")}).`
        : doctor.reason ?? "Scout Computer setup is incomplete.";

    const result: ScoutCapabilityInstallResult = {
      action: "install-capability",
      capability: "computer",
      check: options.check,
      ready: doctor.ready,
      app: {
        status: appStatus,
        bundlePath: location.appPath,
        helperPath: location.helperPath,
      },
      mcp: {
        skipped: mcpSkipped,
        profile: "computer",
        hosts: mcpHosts,
      },
      helperStarted,
      doctor,
      missing: doctor.missing,
      setupUrl: doctor.setupUrl,
      waitCommand: doctor.waitCommand,
      message,
    };

    context.output.writeValue(result, () => renderInstallComputerResult(result));
    if (options.wait && !doctor.ready) {
      throw new ScoutCliError(
        doctor.reason ?? `Timed out waiting for Scout Computer permissions (${doctor.missing.join(", ")}).`,
      );
    }
    return result;
  } finally {
    ownedClient?.close?.();
  }
}
