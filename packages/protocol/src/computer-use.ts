/**
 * Scout Computer protocol contracts: status, agent screens, windows, screenshots,
 * focus, Accessibility UI inspection, and acts under a lease.
 */

export type ComputerActKind =
  | "click"
  | "type"
  | "key"
  | "scroll"
  | "drag"
  | "ax_press"
  | "ax_set"
  | "ocr";

/** The agent screen of a lease. What the host said, or why the call was refused, is under `handoff`. */
export type ComputerLayerStatus = {
  active: boolean;
  owner?: "detached";
  handoff?: Record<string, unknown>;
};

export type ComputerStatus = {
  source?: "scout-computer";
  /** True when the runtime reaches a Scout Computer that serves leases. */
  available: boolean;
  agentConnected: boolean;
  driveState?: string;
  activeLeaseId?: string | null;
  permissions?: {
    accessibility?: string;
    screenRecording?: string;
    notes?: string[];
  };
  reason?: string;
};

export type ComputerPermissionNeed = "accessibility" | "screen_recording";

export type ComputerGrantState = "granted" | "denied" | "unknown";

export type ComputerSetupGuidance = {
  ready: false;
  missing: ComputerPermissionNeed[];
  setupUrl: string;
  waitCommand: string;
  reason?: string;
};

export type ComputerDoctorReport = {
  ready: boolean;
  appInstalled: boolean;
  appPath: string | null;
  helperPath: string | null;
  agentConnected: boolean;
  leasedHost: boolean;
  permissions: {
    accessibility: ComputerGrantState;
    screenRecording: ComputerGrantState;
  };
  browser: {
    ready: boolean;
    native: boolean;
    companion: boolean;
    safari: boolean;
  };
  needed: ComputerPermissionNeed[];
  missing: ComputerPermissionNeed[];
  setupUrl: string | null;
  waitCommand: string | null;
  reason?: string;
};

export type ScoutCapabilityId = "computer" | "desk" | "full";

export type ComputerReceipt = {
  source?: "scout-computer";
  ok: boolean;
  action: string;
  leaseId?: string;
  outputPath?: string;
  data?: unknown;
  error?: string;
  setup?: ComputerSetupGuidance;
  at: number;
};
