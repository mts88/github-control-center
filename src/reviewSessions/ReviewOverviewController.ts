import { toErrorMessage } from "../core/errors";
import { buildOverviewRows, formatAge, toReviewSession } from "./reviewSessions";
import type { IReviewOverviewRow, IReviewSession, IReviewTerminal, ProcessTable } from "./reviewSessions";
import type { ISessionsRead, ISessionsWatcher } from "./reviewSessionsFs";

/** What the webview gets for a row: display text and an opaque token, never a pid, a terminal key or a session id. */
export interface IOverviewViewRow {
  token: string;
  group: IReviewOverviewRow["group"];
  label: string;
  detail: string | undefined;
  status: string;
  age: string;
  worktreePath: string | undefined;
  isFocusable: boolean;
}

export interface IReviewOverviewDeps {
  /** `process.platform` */
  platform: string;
  /** the review terminals of this window; must not hang on a terminal whose pid never resolves */
  listTerminals(): Promise<IReviewTerminal[]>;
  readSessions(): Promise<ISessionsRead>;
  /** undefined = could not be read */
  readProcessTable(): Promise<ProcessTable | undefined>;
  /** whether a pid names a running process; the only liveness check left without a process table */
  isProcessAlive(pid: number): boolean;
  prs(): ReadonlyArray<{ repo: string; number: number; title: string }>;
  postRows(rows: IOverviewViewRow[], notice: string | undefined): void;
  /** false when the terminal is no longer open */
  focusTerminal(terminalKey: string): boolean;
  copyText(text: string): void;
  now(): number;
  log(message: string): void;
  newToken(): string;
  /** calls `onChange` when a session file is created, written or removed; best effort (may never fire) */
  watchSessions(onChange: () => void): ISessionsWatcher;
  /** opens the overview tab (the sidebar's button) */
  openOverview(): void;
}

/** Where the rows are shown: the editor tab and the sidebar view share one controller and one row list. */
export type OverviewSurface = "tab" | "sidebar";

type OverviewMessage = { command: "ready" } | { command: "openOverview" } | { command: "focus" | "copyPath"; token: string };

// Claude Code rewrites a session file when its status changes, so the watcher carries the updates. The interval
// only covers what the watcher cannot see: a session killed without a write, a file system with no change
// events, and the age text moving on.
const SAFETY_REFRESH_INTERVAL_MS = 30_000;
// a burst of writes is read once, and files that keep changing are read at most once a second
const CHANGE_DEBOUNCE_MS = 250;
const MIN_CHANGE_INTERVAL_MS = 1000;
const WINDOWS_PLATFORM = "win32";
const UNREADABLE_NOTICE = "Claude Code session files could not be read: session states are unavailable.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Runtime check of a webview message: the page is not trusted to send what the script was written to send. */
function parseMessage(raw: unknown): OverviewMessage | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const { command, token } = raw;
  if (command === "ready" || command === "openOverview") {
    return { command };
  }
  const isRowCommand = command === "focus" || command === "copyPath";
  return isRowCommand && typeof token === "string" ? { command, token } : undefined;
}

/**
 * Owns the review overview: what is listed, when it is re-read, and what a click may do. No vscode import —
 * terminals, clipboard and the webview are injected, so the whole behaviour is unit-testable.
 */
export class ReviewOverviewController {
  private readonly visibleSurfaces = new Set<OverviewSurface>();
  private safetyTimer: ReturnType<typeof setInterval> | undefined;
  private changeTimer: ReturnType<typeof setTimeout> | undefined;
  private watcher: ISessionsWatcher | undefined;
  private lastChangeRefreshAt = 0;
  private isRefreshing = false;
  private lastPosted: string | undefined;
  private lastProblem = "";
  private lastUnreadable: ReadonlySet<string> = new Set();
  private tokenByKey = new Map<string, string>();
  private rowByToken = new Map<string, IReviewOverviewRow>();

  constructor(private readonly deps: IReviewOverviewDeps) {}

  /** Nothing is read or watched unless at least one surface is on screen. */
  setSurfaceVisible(surface: OverviewSurface, isVisible: boolean): void {
    if (!isVisible) {
      this.visibleSurfaces.delete(surface);
      if (this.visibleSurfaces.size === 0) {
        this.stop();
      }
      return;
    }
    if (this.visibleSurfaces.has(surface)) {
      return;
    }
    this.visibleSurfaces.add(surface);
    // the surface that just appeared is empty: whatever was posted before never reached it
    this.lastPosted = undefined;
    if (this.safetyTimer === undefined) {
      this.safetyTimer = setInterval(() => this.runSafetyRefresh(), SAFETY_REFRESH_INTERVAL_MS);
      this.ensureWatching();
    }
    void this.refresh();
  }

  /** A terminal opened or closed: VSCode says so, no need to wait for the safety refresh. */
  onTerminalsChanged(): void {
    this.scheduleChangeRefresh();
  }

  dispose(): void {
    this.stop();
  }

  async refresh(): Promise<void> {
    if (this.isRefreshing) {
      return;
    }
    this.isRefreshing = true;
    try {
      await this.readAndPost();
    } catch (error) {
      // same philosophy as the poll: the last good rows stay on screen, the reason goes to the log
      this.reportProblem(`Review overview refresh failed: ${toErrorMessage(error)}`);
    } finally {
      this.isRefreshing = false;
    }
  }

  async handleMessage(raw: unknown): Promise<void> {
    const message = parseMessage(raw);
    if (message === undefined) {
      return;
    }
    if (message.command === "openOverview") {
      this.deps.openOverview();
      return;
    }
    if (message.command === "ready") {
      // a webview that was hidden or recreated starts empty: whatever was posted before is gone
      this.lastPosted = undefined;
      await this.refresh();
      return;
    }
    const row = this.rowByToken.get(message.token);
    if (row === undefined) {
      return;
    }
    if (message.command === "copyPath") {
      this.copyPath(row);
      return;
    }
    await this.focus(row);
  }

  private stop(): void {
    this.visibleSurfaces.clear();
    clearInterval(this.safetyTimer);
    this.safetyTimer = undefined;
    clearTimeout(this.changeTimer);
    this.changeTimer = undefined;
    this.watcher?.dispose();
    this.watcher = undefined;
    this.lastUnreadable = new Set();
  }

  private runSafetyRefresh(): void {
    this.ensureWatching();
    void this.refresh();
  }

  /** A watcher cannot start before Claude Code creates the sessions directory, and stops if it is removed. */
  private ensureWatching(): void {
    if (this.watcher?.isWatching()) {
      return;
    }
    this.watcher?.dispose();
    this.watcher = this.deps.watchSessions(() => this.scheduleChangeRefresh());
  }

  private scheduleChangeRefresh(): void {
    const isIdle = this.visibleSurfaces.size === 0;
    if (isIdle || this.changeTimer !== undefined) {
      return;
    }
    const untilNextAllowed = MIN_CHANGE_INTERVAL_MS - (Date.now() - this.lastChangeRefreshAt);
    this.changeTimer = setTimeout(() => this.runChangeRefresh(), Math.max(CHANGE_DEBOUNCE_MS, untilNextAllowed));
  }

  private runChangeRefresh(): void {
    this.changeTimer = undefined;
    if (this.isRefreshing) {
      // the refresh in flight may have read the files before this change: ask again once it is done
      this.scheduleChangeRefresh();
      return;
    }
    this.lastChangeRefreshAt = Date.now();
    void this.refresh();
  }

  private copyPath(row: IReviewOverviewRow): void {
    if (row.worktreePath !== undefined) {
      this.deps.copyText(row.worktreePath);
    }
  }

  private async focus(row: IReviewOverviewRow): Promise<void> {
    const wasFocused = row.isFocusable && this.deps.focusTerminal(row.key);
    const isStaleRow = row.isFocusable && !wasFocused;
    if (isStaleRow) {
      await this.refresh();
    }
  }

  private async readAndPost(): Promise<void> {
    const { deps } = this;
    const [terminals, read, processTable] = await Promise.all([deps.listTerminals(), deps.readSessions(), deps.readProcessTable()]);
    const sessions = read.sessions.map(toReviewSession).filter((session): session is IReviewSession => session !== undefined);
    const rows = buildOverviewRows({ terminals, sessions, processTable, platform: deps.platform, isProcessAlive: deps.isProcessAlive, prs: deps.prs() });
    this.reportProblem(this.describeProblem(read, processTable));
    this.rereadAfterNewlyUnreadable(read.unreadable);
    const hasNoReadableSession = read.sessions.length === 0 && read.unreadable.length > 0;
    this.post(rows, hasNoReadableSession ? UNREADABLE_NOTICE : undefined);
  }

  /**
   * A file caught half-written is read again without waiting for another change event. Only a file that was
   * readable (or absent) on the previous read asks for it: one that stays unreadable — another shape, another
   * machine — costs a single extra read, not one a second.
   */
  private rereadAfterNewlyUnreadable(unreadable: readonly string[]): void {
    const hasNewlyUnreadable = unreadable.some((name) => !this.lastUnreadable.has(name));
    this.lastUnreadable = new Set(unreadable);
    if (hasNewlyUnreadable) {
      this.scheduleChangeRefresh();
    }
  }

  private describeProblem(read: ISessionsRead, processTable: ProcessTable | undefined): string {
    const problems: string[] = [];
    if (read.unreadable.length > 0) {
      problems.push(`skipped session files (unreadable, of an unknown shape, or from another machine): ${[...read.unreadable].sort().join(", ")}`);
    }
    const isProcessTableMissing = processTable === undefined && this.deps.platform !== WINDOWS_PLATFORM;
    if (isProcessTableMissing) {
      problems.push("the process table could not be read (ps), sessions are matched to terminals by folder");
    }
    return problems.length > 0 ? `Review overview: ${problems.join("; ")}` : "";
  }

  /** Logged when the problem changes, not on every 3s refresh. */
  private reportProblem(problem: string): void {
    const isNewProblem = problem !== "" && problem !== this.lastProblem;
    if (isNewProblem) {
      this.deps.log(problem);
    }
    this.lastProblem = problem;
  }

  private post(rows: IReviewOverviewRow[], notice: string | undefined): void {
    const now = this.deps.now();
    // a surviving row keeps its token, so an unchanged list serialises the same and is not posted again
    const tokenByKey = new Map(rows.map((row) => [row.key, this.tokenByKey.get(row.key) ?? this.deps.newToken()]));
    this.tokenByKey = tokenByKey;
    this.rowByToken = new Map(rows.map((row) => [tokenByKey.get(row.key) ?? "", row]));
    const viewRows = rows.map(
      (row): IOverviewViewRow => ({
        token: tokenByKey.get(row.key) ?? "",
        group: row.group,
        label: row.label,
        detail: row.detail,
        status: row.status,
        age: formatAge(row.statusSince, now),
        worktreePath: row.worktreePath,
        isFocusable: row.isFocusable,
      }),
    );
    const serialized = JSON.stringify([viewRows, notice]);
    if (serialized !== this.lastPosted) {
      this.lastPosted = serialized;
      this.deps.postRows(viewRows, notice);
    }
  }
}
