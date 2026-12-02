import type {
  ComputerGrantState,
  ComputerPermissionNeed,
  ComputerReceipt,
  ComputerSetupGuidance,
  ComputerStatus,
} from "@openscout/protocol";

export const COMPUTER_SETUP_URL_BASE = "scout-computer://setup";
export const ALL_COMPUTER_PERMISSION_NEEDS: readonly ComputerPermissionNeed[] = [
  "accessibility",
  "screen_recording",
];

const PERMISSION_NEED_SET = new Set<string>(ALL_COMPUTER_PERMISSION_NEEDS);

export function normalizeComputerGrantState(value: string | undefined | null): ComputerGrantState {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "granted" || normalized === "allowed" || normalized === "true") return "granted";
  if (normalized === "denied" || normalized === "off" || normalized === "false") return "denied";
  return "unknown";
}

export function normalizeComputerPermissionNeeds(
  values: readonly string[] | undefined,
): ComputerPermissionNeed[] {
  if (!values) return [...ALL_COMPUTER_PERMISSION_NEEDS];
  const seen = new Set<ComputerPermissionNeed>();
  for (const raw of values) {
    const trimmed = raw.trim().toLowerCase().replace(/-/g, "_");
    const canonical = trimmed === "screenrecording" ? "screen_recording" : trimmed;
    if (PERMISSION_NEED_SET.has(canonical)) {
      seen.add(canonical as ComputerPermissionNeed);
    }
  }
  return ALL_COMPUTER_PERMISSION_NEEDS.filter((need) => seen.has(need));
}

export function buildComputerSetupUrl(
  missing: readonly ComputerPermissionNeed[],
  reason?: string,
): string {
  const needs = normalizeComputerPermissionNeeds(missing);
  const params = new URLSearchParams();
  if (needs.length > 0) {
    params.set("need", needs.join(","));
  }
  const cleanReason = reason?.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);
  if (cleanReason) {
    params.set("reason", cleanReason);
  }
  const query = params.toString();
  return query ? `${COMPUTER_SETUP_URL_BASE}?${query}` : COMPUTER_SETUP_URL_BASE;
}

export function buildComputerWaitCommand(missing: readonly ComputerPermissionNeed[]): string {
  const needs = normalizeComputerPermissionNeeds(missing);
  const needFlag = needs.length > 0 ? ` --need ${needs.join(",")}` : "";
  return `scout computer doctor --wait${needFlag} --json`;
}

export function buildComputerSetupGuidance(
  missing: readonly ComputerPermissionNeed[],
  reason?: string,
): ComputerSetupGuidance | null {
  const needs = normalizeComputerPermissionNeeds(missing);
  if (needs.length === 0) return null;
  return {
    ready: false,
    missing: needs,
    setupUrl: buildComputerSetupUrl(needs, reason),
    waitCommand: buildComputerWaitCommand(needs),
    ...(reason ? { reason } : {}),
  };
}

export function detectMissingComputerPermissions(
  status: ComputerStatus | undefined,
  needed: readonly ComputerPermissionNeed[] = ALL_COMPUTER_PERMISSION_NEEDS,
): ComputerPermissionNeed[] {
  const requested = normalizeComputerPermissionNeeds(needed);
  if (requested.length === 0) return [];
  if (!status) return requested;

  const accessibility = normalizeComputerGrantState(status.permissions?.accessibility);
  const screenRecording = normalizeComputerGrantState(status.permissions?.screenRecording);

  const missing: ComputerPermissionNeed[] = [];
  for (const need of requested) {
    if (need === "accessibility" && accessibility !== "granted") {
      missing.push("accessibility");
    } else if (need === "screen_recording" && screenRecording !== "granted") {
      missing.push("screen_recording");
    }
  }
  return missing;
}

const SCREEN_RECORDING_ACTIONS = new Set(["screenshot", "ocr", "layer_snapshot", "layer.snapshot", "screen.snapshot"]);
const ACCESSIBILITY_ACTIONS = new Set([
  "inspect", "click", "type", "key", "scroll", "drag", "ax_press", "ax_set", "focus", "windows",
]);

/**
 * Infers which macOS TCC permissions are missing from a failed computer receipt.
 * Returns an empty array for ordinary non-permission failures (e.g. bad params,
 * lease_pending, lease_refused, target_not_found) so callers never get misleading
 * setup prompts.
 */
export function inferComputerPermissionNeedsFromFailure(
  action: string,
  error?: string,
  data?: unknown,
): ComputerPermissionNeed[] {
  const text = `${error ?? ""} ${typeof (data as { detail?: unknown } | undefined)?.detail === "string" ? (data as { detail: string }).detail : ""}`.toLowerCase();
  const code = typeof (data as { code?: unknown } | undefined)?.code === "string"
    ? (data as { code: string }).code.toLowerCase()
    : "";

  // Explicit lease/consent/input refusals are not TCC permission errors.
  if (
    code === "scoped_lease_required"
    || code === "lease_pending"
    || code === "lease_refused"
    || code === "lease_ended"
    || code === "lease_stopped"
    || code === "lease_unknown"
    || code === "drive_token_required"
    || code === "invalid_params"
    || code === "target_not_covered"
    || code === "target_protected"
    || code === "target_not_found"
    || code === "secure_input"
    || code === "tier_not_granted"
  ) {
    return [];
  }

  const missing = new Set<ComputerPermissionNeed>();
  if (
    /screen\s*recording|screen\s*capture|cgpreflightscreencapture|scshareablecontent/.test(text)
    || code === "screen_recording_denied"
  ) {
    missing.add("screen_recording");
  }
  if (
    /accessibility|ax_not_trusted|axisprocesstrusted|assistive/.test(text)
    || code === "accessibility_denied"
  ) {
    missing.add("accessibility");
  }
  if (missing.size === 0 && /permission|tcc|not authorized|not trusted/.test(text)) {
    if (SCREEN_RECORDING_ACTIONS.has(action)) {
      missing.add("screen_recording");
    } else if (ACCESSIBILITY_ACTIONS.has(action)) {
      missing.add("accessibility");
    } else {
      missing.add("accessibility");
      missing.add("screen_recording");
    }
  }
  return ALL_COMPUTER_PERMISSION_NEEDS.filter((need) => missing.has(need));
}

export function attachComputerSetupGuidance(
  receipt: ComputerReceipt,
  status?: ComputerStatus,
): ComputerReceipt {
  if (receipt.ok || receipt.setup) return receipt;
  let missing = inferComputerPermissionNeedsFromFailure(receipt.action, receipt.error, receipt.data);
  if (missing.length === 0 && status && !status.available) {
    missing = detectMissingComputerPermissions(status);
  }
  const setup = buildComputerSetupGuidance(missing, receipt.error);
  return setup ? { ...receipt, setup } : receipt;
}
