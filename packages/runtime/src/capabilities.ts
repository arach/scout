import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { ScoutCapabilityId } from "@openscout/protocol";

import { assertTestIsolatedUserData, resolveOpenScoutHome } from "./support-paths.js";

export const SCOUT_CAPABILITY_IDS = ["computer", "desk", "full"] as const;

export type ScoutCapabilitiesRecord = {
  schema: 1;
  capabilities: ScoutCapabilityId[];
  updatedAt: number;
  appPath?: string;
  version?: string;
};

const VALID_CAPABILITIES = new Set<string>(SCOUT_CAPABILITY_IDS);

export function isScoutCapabilityId(value: string): value is ScoutCapabilityId {
  return VALID_CAPABILITIES.has(value);
}

export function scoutCapabilitiesPath(openscoutHome = resolveOpenScoutHome()): string {
  return join(openscoutHome, "capabilities.json");
}

function normalizeCapabilities(raw: unknown): ScoutCapabilityId[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<ScoutCapabilityId>();
  for (const item of raw) {
    if (typeof item === "string" && isScoutCapabilityId(item)) {
      seen.add(item);
    }
  }
  return SCOUT_CAPABILITY_IDS.filter((id) => seen.has(id));
}

export function readScoutCapabilities(openscoutHome = resolveOpenScoutHome()): ScoutCapabilitiesRecord {
  const filePath = scoutCapabilitiesPath(openscoutHome);
  if (!existsSync(filePath)) {
    return { schema: 1, capabilities: [], updatedAt: 0 };
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<ScoutCapabilitiesRecord>;
    return {
      schema: 1,
      capabilities: normalizeCapabilities(parsed.capabilities),
      updatedAt: typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0,
      ...(typeof parsed.appPath === "string" && parsed.appPath.trim() ? { appPath: parsed.appPath.trim() } : {}),
      ...(typeof parsed.version === "string" && parsed.version.trim() ? { version: parsed.version.trim() } : {}),
    };
  } catch {
    return { schema: 1, capabilities: [], updatedAt: 0 };
  }
}

export function enableScoutCapability(
  capability: ScoutCapabilityId,
  options: {
    openscoutHome?: string;
    appPath?: string;
    version?: string;
    now?: number;
  } = {},
): ScoutCapabilitiesRecord {
  if (!options.openscoutHome) {
    assertTestIsolatedUserData("write Scout capabilities", "OPENSCOUT_HOME");
  }
  const home = options.openscoutHome ?? resolveOpenScoutHome();
  const current = readScoutCapabilities(home);
  const capabilities = normalizeCapabilities([...current.capabilities, capability]);
  const next: ScoutCapabilitiesRecord = {
    schema: 1,
    capabilities,
    updatedAt: options.now ?? Date.now(),
    ...(options.appPath ?? current.appPath ? { appPath: options.appPath ?? current.appPath } : {}),
    ...(options.version ?? current.version ? { version: options.version ?? current.version } : {}),
  };
  const filePath = scoutCapabilitiesPath(home);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return next;
}

export function hasScoutCapability(
  capability: ScoutCapabilityId,
  openscoutHome = resolveOpenScoutHome(),
): boolean {
  const record = readScoutCapabilities(openscoutHome);
  return record.capabilities.includes(capability) || record.capabilities.includes("full");
}
