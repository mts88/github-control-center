import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReviewOverviewController, type IOverviewViewRow, type IReviewOverviewDeps } from "./ReviewOverviewController";
import type { IClaudeSession, IProcessInfo, IReviewTerminal } from "./reviewSessions";

const REVIEW_CWD = "/home/dev/acme/.claude/worktrees/pr-12";

function session(overrides: Partial<IClaudeSession>): IClaudeSession {
  return { pid: 500, cwd: REVIEW_CWD, status: "busy", statusUpdatedAt: undefined, startedAt: undefined, procStart: undefined, ...overrides };
}

function terminal(overrides: Partial<IReviewTerminal>): IReviewTerminal {
  return { key: "t1", repo: "acme/app", prNumber: 12, shellPid: 100, cwd: "/home/dev/acme", ...overrides };
}

function processTable(...rows: Array<[pid: number, ppid: number]>): Map<number, IProcessInfo> {
  return new Map(rows.map(([pid, ppid]) => [pid, { pid, ppid, startedAt: "" }]));
}

interface IHarness {
  deps: IReviewOverviewDeps;
  controller: ReviewOverviewController;
  posted: Array<{ rows: IOverviewViewRow[]; notice: string | undefined }>;
  logged: string[];
  state: { terminals: IReviewTerminal[]; sessions: IClaudeSession[]; unreadable: string[]; table: Map<number, IProcessInfo> | undefined; now: number };
}

function createHarness(): IHarness {
  const state: IHarness["state"] = { terminals: [terminal({})], sessions: [session({})], unreadable: [], table: processTable([500, 100]), now: 1_000_000 };
  const posted: IHarness["posted"] = [];
  const logged: string[] = [];
  let tokenCount = 0;
  const deps: IReviewOverviewDeps = {
    platform: "darwin",
    listTerminals: vi.fn(async () => state.terminals),
    readSessions: vi.fn(async () => ({ sessions: state.sessions, unreadable: state.unreadable })),
    readProcessTable: vi.fn(async () => state.table),
    prs: () => [{ repo: "acme/app", number: 12, title: "Fix the thing" }],
    postRows: (rows, notice) => void posted.push({ rows, notice }),
    focusTerminal: vi.fn(() => true),
    copyText: vi.fn(),
    now: () => state.now,
    log: (message) => void logged.push(message),
    newToken: () => `token-${(tokenCount += 1)}`,
  };
  return { deps, controller: new ReviewOverviewController(deps), posted, logged, state };
}

describe("ReviewOverviewController", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("refresh", () => {
    it("posts one row per review terminal with a token instead of any internal id", async () => {
      const { controller, posted } = createHarness();

      await controller.refresh();

      expect(posted).toEqual([
        {
          rows: [
            {
              token: "token-1",
              group: "terminal",
              label: "acme/app #12",
              detail: "Fix the thing",
              status: "busy",
              age: "",
              worktreePath: REVIEW_CWD,
              isFocusable: true,
            },
          ],
          notice: undefined,
        },
      ]);
    });

    it("ignores sessions that are not reviews", async () => {
      const { controller, posted, state } = createHarness();
      state.terminals = [];
      state.sessions = [session({ cwd: "/home/dev/acme" })];

      await controller.refresh();

      expect(posted[0].rows).toEqual([]);
    });

    it("does not post again while nothing changed, and keeps a row's token when it does", async () => {
      const { controller, posted, state } = createHarness();
      await controller.refresh();
      await controller.refresh();
      expect(posted).toHaveLength(1);

      state.sessions = [session({ status: "idle" })];
      await controller.refresh();

      expect(posted).toHaveLength(2);
      expect(posted[1].rows[0]).toMatchObject({ token: "token-1", status: "idle" });
    });

    it("posts again when only the age text moved on", async () => {
      const { controller, posted, state } = createHarness();
      state.sessions = [session({ statusUpdatedAt: state.now })];
      await controller.refresh();

      state.now += 61_000;
      await controller.refresh();

      expect(posted.map((post) => post.rows[0].age)).toEqual(["<1m", "1m"]);
    });

    it("does not stack a refresh on one still in flight", async () => {
      const { controller, deps } = createHarness();

      await Promise.all([controller.refresh(), controller.refresh()]);

      expect(deps.readSessions).toHaveBeenCalledTimes(1);
    });

    it("explains itself when no session file could be read", async () => {
      const { controller, posted, state } = createHarness();
      state.sessions = [];
      state.unreadable = ["500.json"];

      await controller.refresh();

      expect(posted[0].rows[0]).toMatchObject({ status: "no session" });
      expect(posted[0].notice).toContain("could not be read");
    });

    it("logs a failure once per change of state, not once per refresh", async () => {
      const { controller, logged, state } = createHarness();
      state.unreadable = ["9.json"];
      await controller.refresh();
      await controller.refresh();
      expect(logged).toHaveLength(1);
      expect(logged[0]).toContain("9.json");

      state.unreadable = [];
      state.table = undefined;
      await controller.refresh();
      await controller.refresh();

      expect(logged).toHaveLength(2);
      expect(logged[1]).toContain("process table");
    });

    it("does not log a missing process table on Windows, where none is expected", async () => {
      const harness = createHarness();
      const controller = new ReviewOverviewController({ ...harness.deps, platform: "win32" });
      harness.state.table = undefined;

      await controller.refresh();

      expect(harness.logged).toEqual([]);
    });

    it("keeps the last rows and logs when a refresh throws", async () => {
      const { controller, deps, posted, logged } = createHarness();
      await controller.refresh();
      vi.mocked(deps.listTerminals).mockRejectedValue(new Error("boom"));

      await controller.refresh();
      await controller.refresh();

      expect(posted).toHaveLength(1);
      expect(logged).toEqual([expect.stringContaining("boom")]);
    });
  });

  describe("visibility", () => {
    it("refreshes on becoming visible, then every three seconds, and stops when hidden", async () => {
      const { controller, deps } = createHarness();

      controller.setVisible(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(deps.readSessions).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(6_000);
      expect(deps.readSessions).toHaveBeenCalledTimes(3);

      controller.setVisible(false);
      await vi.advanceTimersByTimeAsync(9_000);
      expect(deps.readSessions).toHaveBeenCalledTimes(3);
    });

    it("does not start a second timer when told it is visible twice", async () => {
      const { controller, deps } = createHarness();

      controller.setVisible(true);
      controller.setVisible(true);
      await vi.advanceTimersByTimeAsync(3_000);

      expect(vi.mocked(deps.readSessions).mock.calls.length).toBeLessThanOrEqual(3);
      expect(vi.getTimerCount()).toBe(1);
    });

    it("stops on dispose", async () => {
      const { controller } = createHarness();
      controller.setVisible(true);

      controller.dispose();

      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe("messages from the webview", () => {
    it("posts the rows again when the page says it is ready, even if nothing changed", async () => {
      const { controller, posted } = createHarness();
      await controller.refresh();

      await controller.handleMessage({ command: "ready" });

      expect(posted).toHaveLength(2);
    });

    it("focuses the terminal behind a token it issued", async () => {
      const { controller, deps } = createHarness();
      await controller.refresh();

      await controller.handleMessage({ command: "focus", token: "token-1" });

      expect(deps.focusTerminal).toHaveBeenCalledWith("t1");
    });

    it("copies the worktree path behind a token it issued", async () => {
      const { controller, deps } = createHarness();
      await controller.refresh();

      await controller.handleMessage({ command: "copyPath", token: "token-1" });

      expect(deps.copyText).toHaveBeenCalledWith(REVIEW_CWD);
    });

    it("ignores a token it never issued, or one whose row is gone", async () => {
      const { controller, deps, state } = createHarness();
      await controller.refresh();
      await controller.handleMessage({ command: "focus", token: "t1" });
      await controller.handleMessage({ command: "copyPath", token: "token-2" });

      state.terminals = [];
      state.sessions = [];
      await controller.refresh();
      await controller.handleMessage({ command: "focus", token: "token-1" });

      expect(deps.focusTerminal).not.toHaveBeenCalled();
      expect(deps.copyText).not.toHaveBeenCalled();
    });

    it("ignores anything that is not one of its messages", async () => {
      const { controller, deps } = createHarness();
      await controller.refresh();

      await controller.handleMessage(undefined);
      await controller.handleMessage("focus");
      await controller.handleMessage({ command: "focus" });
      await controller.handleMessage({ command: "focus", token: 1 });
      await controller.handleMessage({ command: "run", token: "token-1" });
      await controller.handleMessage({ command: "focus", token: "token-1", path: "/etc" });

      expect(deps.focusTerminal).toHaveBeenCalledTimes(1);
      expect(deps.focusTerminal).toHaveBeenCalledWith("t1");
      expect(deps.copyText).not.toHaveBeenCalled();
    });

    it("never focuses a session that has no terminal in this window", async () => {
      const { controller, deps, state } = createHarness();
      state.terminals = [];
      await controller.refresh();

      await controller.handleMessage({ command: "focus", token: "token-1" });

      expect(deps.focusTerminal).not.toHaveBeenCalled();
    });

    it("refreshes when the terminal behind a click is already closed", async () => {
      const { controller, deps, posted, state } = createHarness();
      await controller.refresh();
      vi.mocked(deps.focusTerminal).mockReturnValue(false);
      state.terminals = [];
      state.sessions = [];

      await controller.handleMessage({ command: "focus", token: "token-1" });

      expect(posted.at(-1)?.rows).toEqual([]);
    });
  });
});
