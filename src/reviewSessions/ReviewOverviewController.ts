import { toErrorMessage } from "../core/errors";
import { buildOverviewRows, formatAge, toReviewSession } from "./reviewSessions";
import type { IReviewOverviewRow, IReviewSession, IReviewTerminal, ProcessTable } from "./reviewSessions";
import type { ISessionsRead } from "./reviewSessionsFs";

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
  prs(): ReadonlyArray<{ repo: string; number: number; title: string }>;
  postRows(rows: IOverviewViewRow[], notice: string | undefined): void;
  /** false when the terminal is no longer open */
  focusTerminal(terminalKey: string): boolean;
  copyText(text: string): void;
  now(): number;
  log(message: string): void;
  newToken(): string;
}

type OverviewMessage = { command: "ready" } | { command: "focus" | "copyPath"; token: string };

const REFRESH_INTERVAL_MS = 3000;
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
  if (command === "ready") {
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
  private timer: ReturnType<typeof setInterval> | undefined;
  private isRefreshing = false;
  private lastPosted: string | undefined;
  private lastProblem = "";
  private tokenByKey = new Map<string, string>();
  private rowByToken = new Map<string, IReviewOverviewRow>();

  constructor(private readonly deps: IReviewOverviewDeps) {}

  /** The refresh loop runs only while the page is on screen. */
  setVisible(isVisible: boolean): void {
    if (!isVisible) {
      this.stop();
      return;
    }
    if (this.timer === undefined) {
      this.timer = setInterval(() => void this.refresh(), REFRESH_INTERVAL_MS);
      void this.refresh();
    }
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
    clearInterval(this.timer);
    this.timer = undefined;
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
    const rows = buildOverviewRows({ terminals, sessions, processTable, platform: deps.platform, prs: deps.prs() });
    this.reportProblem(this.describeProblem(read, processTable));
    const hasNoReadableSession = read.sessions.length === 0 && read.unreadable.length > 0;
    this.post(rows, hasNoReadableSession ? UNREADABLE_NOTICE : undefined);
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
