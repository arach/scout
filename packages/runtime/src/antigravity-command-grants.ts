import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { resolveOpenScoutHome } from "./support-paths.js";

/**
 * The two "Yes, and always allow" choices Antigravity's own run_command menu
 * offers, kept by Scout when the operator picks one from a Scout surface:
 *
 * - `session`: commands that start with this command, for the rest of this
 *   Antigravity conversation. Held in memory; a restart forgets it.
 * - `project`: commands that start with this command, in this project, kept
 *   in `antigravity-command-grants.json` under the OpenScout home.
 *
 * A grant covers the exact command, or that command followed by more
 * arguments. It never covers a command that chains, pipes, redirects or
 * substitutes past the granted text.
 */

const MAX_COMMAND = 2_000;
const MAX_SESSIONS = 200;
const MAX_PER_SESSION = 50;
const MAX_PROJECT_GRANTS = 500;
/** What may not follow a granted prefix: anything that starts another command or reads past the arguments. */
const PAST_ARGUMENTS = /[;&|<>`\n\r$()\\]/u;

export type AntigravityGrantScope = "session" | "project";
type ProjectGrant = { projectRoot: string; command: string; at: number };

export function antigravityGrantsPath(): string {
  return join(resolveOpenScoutHome(), "antigravity-command-grants.json");
}

/** True when `prefix` grants `command`: the same command, or it with more plain arguments. */
export function grantCovers(prefix: string, command: string): boolean {
  const granted = prefix.trim();
  const call = command.trim();
  if (!granted || !call) return false;
  if (call === granted) return true;
  return call.startsWith(`${granted} `) && !PAST_ARGUMENTS.test(call.slice(granted.length));
}

export class AntigravityCommandGrants {
  private readonly sessions = new Map<string, string[]>();

  constructor(private readonly path: string = antigravityGrantsPath(), private readonly now: () => number = Date.now) {}

  /** The scope that already allows this command, if any. */
  covers(input: { sessionId: string; projectRoot: string; command: string }): AntigravityGrantScope | null {
    if ((this.sessions.get(input.sessionId) ?? []).some((prefix) => grantCovers(prefix, input.command))) return "session";
    const root = resolve(input.projectRoot);
    if (this.readProject().some((grant) => grant.projectRoot === root && grantCovers(grant.command, input.command))) return "project";
    return null;
  }

  grant(scope: AntigravityGrantScope, input: { sessionId: string; projectRoot: string; command: string }): void {
    const command = input.command.trim();
    if (!command || command.length > MAX_COMMAND) return;
    if (scope === "session") {
      const list = (this.sessions.get(input.sessionId) ?? []).filter((prefix) => prefix !== command);
      list.push(command);
      this.sessions.delete(input.sessionId);
      this.sessions.set(input.sessionId, list.slice(-MAX_PER_SESSION));
      // Oldest conversation goes first.
      while (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value!);
      return;
    }
    const root = resolve(input.projectRoot);
    const grants = this.readProject().filter((grant) => !(grant.projectRoot === root && grant.command === command));
    grants.push({ projectRoot: root, command, at: this.now() });
    mkdirSync(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify({ version: 1, grants: grants.slice(-MAX_PROJECT_GRANTS) }, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, this.path);
  }

  private readProject(): ProjectGrant[] {
    if (!existsSync(this.path)) return [];
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf8")) as { version?: unknown; grants?: unknown };
      if (raw?.version !== 1 || !Array.isArray(raw.grants)) return [];
      return raw.grants.filter((grant): grant is ProjectGrant => Boolean(grant)
        && typeof grant.projectRoot === "string" && typeof grant.command === "string" && typeof grant.at === "number");
    } catch {
      // An unreadable file grants nothing; the call goes to the operator.
      return [];
    }
  }
}
