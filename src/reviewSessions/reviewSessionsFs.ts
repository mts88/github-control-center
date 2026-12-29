import { execFile } from "node:child_process";
import { watch } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseSession } from "./reviewSessions";
import type { IClaudeSession, IProcessInfo, ProcessTable } from "./reviewSessions";

export interface ISessionsRead {
  sessions: IClaudeSession[];
  /** file names that were skipped: not JSON, not a session, or written on another machine */
  unreadable: string[];
}

const SESSION_FILE_SUFFIX = ".json";
const PROCESS_LINE_PATTERN = /^\s*(\d+)\s+(\d+)\s+(\S.*)$/;
const PS_TIMEOUT_MS = 2000;
const WINDOWS_PLATFORM = "win32";

async function readSessionFile(path: string, platform: string): Promise<IClaudeSession | undefined> {
  try {
    return parseSession(JSON.parse(await readFile(path, "utf8")), platform);
  } catch {
    // unreadable, or caught half-written: the next refresh reads it again
    return undefined;
  }
}

/**
 * The sessions Claude Code keeps in `dir` (`~/.claude/sessions`, one `<pid>.json` per live session). The layout is
 * internal to Claude Code: a missing directory or a file of another shape is not an error, it is just not a session.
 */
export async function readSessions(dir: string, platform: string): Promise<ISessionsRead> {
  let names: string[];
  try {
    names = (await readdir(dir)).filter((name) => name.endsWith(SESSION_FILE_SUFFIX));
  } catch {
    return { sessions: [], unreadable: [] };
  }
  const parsed = await Promise.all(names.map((name) => readSessionFile(join(dir, name), platform)));
  const sessions = parsed.filter((session): session is IClaudeSession => session !== undefined);
  const unreadable = names.filter((_name, index) => parsed[index] === undefined);
  return { sessions, unreadable };
}

/** Parses `ps -o pid=,ppid=,lstart=` output; lines of any other shape are skipped. */
export function parseProcessTable(stdout: string): Map<number, IProcessInfo> {
  const table = new Map<number, IProcessInfo>();
  for (const line of stdout.split(/\r?\n/)) {
    const match = PROCESS_LINE_PATTERN.exec(line);
    if (match) {
      const pid = Number(match[1]);
      table.set(pid, { pid, ppid: Number(match[2]), startedAt: match[3].trim() });
    }
  }
  return table;
}

/**
 * Every process with its parent and start time, or undefined when it cannot be had: Windows has no ps, a BusyBox
 * ps rejects the columns, a wedged one hits the timeout. Callers treat undefined as "unknown", never as "empty".
 */
export function readProcessTable(platform: string): Promise<ProcessTable | undefined> {
  if (platform === WINDOWS_PLATFORM) {
    return Promise.resolve(undefined);
  }
  return new Promise((resolve) => {
    // UTC and the C locale: the start time is compared with the one Claude Code wrote in the session file
    const env = { ...process.env, TZ: "UTC", LC_ALL: "C" };
    execFile("ps", ["-ax", "-o", "pid=,ppid=,lstart="], { env, timeout: PS_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      resolve(error ? undefined : parseProcessTable(stdout));
    });
  });
}

/** True when `pid` names a running process. Signal 0 sends nothing: it only checks that the pid can be signalled. */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists and belongs to another user
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

export interface ISessionsWatcher {
  dispose(): void;
  /** false when the directory could not be watched, or no longer is: the caller may try again later */
  isWatching(): boolean;
}

/**
 * Calls `onChange` whenever something in `dir` is created, written or removed — Claude Code rewrites a session
 * file when its status changes, so this is how the overview learns of it without polling. Best effort: a missing
 * directory or a file system without change events (some network homes) yields a watcher that never fires, which
 * is why the caller keeps a slow safety refresh.
 */
export function watchSessions(dir: string, onChange: () => void): ISessionsWatcher {
  try {
    const watcher = watch(dir, { persistent: false }, () => onChange());
    let isWatching = true;
    const close = (): void => {
      isWatching = false;
      watcher.close();
    };
    // an error after start (the directory was removed) must not reach the extension host as an unhandled event
    watcher.on("error", close);
    return { dispose: close, isWatching: () => isWatching };
  } catch {
    return { dispose: () => undefined, isWatching: () => false };
  }
}
