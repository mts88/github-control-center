import { describe, expect, it } from "vitest";
import { buildOverviewRows, findOwningTerminal, formatAge, isSameProcess, parseSession, toReviewSession } from "./reviewSessions";
import type { IClaudeSession, IProcessInfo, IReviewSession, IReviewTerminal } from "./reviewSessions";

const VALID_FILE = {
  pid: 7257,
  sessionId: "edcd8a27-f555-49fc-8cbf-2e2a908e33b9",
  cwd: "/home/dev/acme/.claude/worktrees/pr-12",
  status: "busy",
  statusUpdatedAt: 1798535552539,
  startedAt: 1798535543785,
  procStart: "Tue Dec 29 09:12:23 2026",
  pidDomain: "darwin",
  name: "PR 12 code review",
};

function session(overrides: Partial<IClaudeSession>): IClaudeSession {
  return {
    pid: 1,
    cwd: "/home/dev/acme/.claude/worktrees/pr-12",
    status: "busy",
    statusUpdatedAt: undefined,
    startedAt: undefined,
    procStart: undefined,
    ...overrides,
  };
}

describe("parseSession", () => {
  it("keeps only the fields the overview uses", () => {
    expect(parseSession(VALID_FILE, "darwin")).toEqual({
      pid: 7257,
      cwd: "/home/dev/acme/.claude/worktrees/pr-12",
      status: "busy",
      statusUpdatedAt: 1798535552539,
      startedAt: 1798535543785,
      procStart: "Tue Dec 29 09:12:23 2026",
    });
  });

  it("rejects anything that is not an object with a numeric pid and a string cwd", () => {
    expect(parseSession(null, "darwin")).toBeUndefined();
    expect(parseSession("busy", "darwin")).toBeUndefined();
    expect(parseSession([VALID_FILE], "darwin")).toBeUndefined();
    expect(parseSession({ ...VALID_FILE, pid: "7257" }, "darwin")).toBeUndefined();
    expect(parseSession({ ...VALID_FILE, pid: 1.5 }, "darwin")).toBeUndefined();
    expect(parseSession({ ...VALID_FILE, cwd: undefined }, "darwin")).toBeUndefined();
  });

  it("keeps an unknown status as it is and falls back to 'unknown' when it is missing", () => {
    expect(parseSession({ ...VALID_FILE, status: "waiting" }, "darwin")?.status).toBe("waiting");
    expect(parseSession({ ...VALID_FILE, status: undefined }, "darwin")?.status).toBe("unknown");
    expect(parseSession({ ...VALID_FILE, status: 3 }, "darwin")?.status).toBe("unknown");
  });

  it("drops optional fields of the wrong type instead of the whole session", () => {
    const parsed = parseSession({ ...VALID_FILE, statusUpdatedAt: "now", startedAt: null, procStart: 5 }, "darwin");

    expect(parsed).toMatchObject({ pid: 7257, statusUpdatedAt: undefined, startedAt: undefined, procStart: undefined });
  });

  it("skips a session written for another pid namespace", () => {
    expect(parseSession({ ...VALID_FILE, pidDomain: "linux" }, "darwin")).toBeUndefined();
  });

  it("keeps a session that does not say which pid namespace it belongs to", () => {
    expect(parseSession({ ...VALID_FILE, pidDomain: undefined }, "darwin")).toBeDefined();
  });
});

describe("toReviewSession", () => {
  it("splits a review worktree cwd into clone, worktree and PR number", () => {
    expect(toReviewSession(session({ cwd: "/home/dev/acme/.claude/worktrees/pr-12" }))).toMatchObject({
      clonePath: "/home/dev/acme",
      worktreePath: "/home/dev/acme/.claude/worktrees/pr-12",
      prNumber: 12,
    });
  });

  it("accepts a cwd below the worktree and still reports the worktree root", () => {
    expect(toReviewSession(session({ cwd: "/home/dev/acme/.claude/worktrees/pr-12/src/app" }))).toMatchObject({
      clonePath: "/home/dev/acme",
      worktreePath: "/home/dev/acme/.claude/worktrees/pr-12",
      prNumber: 12,
    });
  });

  it("understands Windows separators", () => {
    expect(toReviewSession(session({ cwd: "C:\\dev\\acme\\.claude\\worktrees\\pr-7" }))).toMatchObject({
      clonePath: "C:\\dev\\acme",
      worktreePath: "C:\\dev\\acme\\.claude\\worktrees\\pr-7",
      prNumber: 7,
    });
  });

  it("ignores sessions that are not in a pr-<n> worktree", () => {
    expect(toReviewSession(session({ cwd: "/home/dev/acme" }))).toBeUndefined();
    expect(toReviewSession(session({ cwd: "/home/dev/acme/.claude/worktrees/code-review-overview" }))).toBeUndefined();
    expect(toReviewSession(session({ cwd: "/home/dev/acme/.claude/worktrees/pr-12b" }))).toBeUndefined();
    expect(toReviewSession(session({ cwd: "/home/dev/acme/.claude/worktrees/pr-" }))).toBeUndefined();
  });

  it("keeps the session fields", () => {
    expect(toReviewSession(session({ pid: 42, status: "idle" }))).toMatchObject({ pid: 42, status: "idle" });
  });
});

function alwaysAlive(): boolean {
  return true;
}

function reviewSession(overrides: Partial<IReviewSession>): IReviewSession {
  return {
    ...session({}),
    clonePath: "/home/dev/acme",
    worktreePath: "/home/dev/acme/.claude/worktrees/pr-12",
    prNumber: 12,
    ...overrides,
  };
}

function terminal(overrides: Partial<IReviewTerminal>): IReviewTerminal {
  return { key: "t1", repo: "acme/app", prNumber: 12, shellPid: 100, cwd: "/home/dev/acme", ...overrides };
}

function processTable(...rows: Array<[pid: number, ppid: number, startedAt?: string]>): Map<number, IProcessInfo> {
  return new Map(rows.map(([pid, ppid, startedAt]) => [pid, { pid, ppid, startedAt: startedAt ?? "Tue Dec 29 09:12:23 2026" }]));
}

describe("isSameProcess", () => {
  it("is true when the pid runs and started when the session file says", () => {
    const table = processTable([500, 100, "Tue Dec 29 09:12:23 2026"]);

    expect(isSameProcess(session({ pid: 500, procStart: "Tue Dec 29 09:12:23 2026" }), table, alwaysAlive)).toBe(true);
  });

  it("ignores the padding ps puts in front of a one-digit day", () => {
    const table = processTable([500, 100, "Wed Dec  9 09:12:23 2026"]);

    expect(isSameProcess(session({ pid: 500, procStart: "Wed Dec 9 09:12:23 2026" }), table, alwaysAlive)).toBe(true);
  });

  it("is false when the pid is gone", () => {
    expect(isSameProcess(session({ pid: 500 }), processTable([501, 100]), alwaysAlive)).toBe(false);
  });

  it("is false when the pid was reused by a process started at another time", () => {
    const table = processTable([500, 100, "Wed Dec 30 18:00:00 2026"]);

    expect(isSameProcess(session({ pid: 500, procStart: "Tue Dec 29 09:12:23 2026" }), table, alwaysAlive)).toBe(false);
  });

  it("trusts the pid alone when the file has no start time", () => {
    expect(isSameProcess(session({ pid: 500, procStart: undefined }), processTable([500, 100]), alwaysAlive)).toBe(true);
  });

  it("asks whether the pid is alive when the process table could not be read", () => {
    expect(isSameProcess(session({ pid: 500 }), undefined, (pid) => pid === 500)).toBe(true);
    expect(isSameProcess(session({ pid: 500 }), undefined, () => false)).toBe(false);
  });

  it("trusts the process table over the liveness probe when it has one", () => {
    expect(isSameProcess(session({ pid: 500 }), processTable([500, 100]), () => false)).toBe(true);
    expect(isSameProcess(session({ pid: 500 }), processTable([501, 100]), alwaysAlive)).toBe(false);
  });
});

describe("findOwningTerminal", () => {
  it("finds the terminal whose shell is the parent of the session", () => {
    const terminals = [terminal({ key: "t1", shellPid: 100 }), terminal({ key: "t2", shellPid: 200 })];

    expect(findOwningTerminal(reviewSession({ pid: 500 }), terminals, processTable([500, 200]), "darwin")?.key).toBe("t2");
  });

  it("walks up through wrappers between the shell and the session", () => {
    const table = processTable([500, 400], [400, 300], [300, 100]);

    expect(findOwningTerminal(reviewSession({ pid: 500 }), [terminal({ shellPid: 100 })], table, "darwin")?.key).toBe("t1");
  });

  it("gives up after eight ancestors", () => {
    const chain = Array.from({ length: 10 }, (_unused, index): [number, number] => [500 + index, 501 + index]);

    expect(findOwningTerminal(reviewSession({ pid: 500 }), [terminal({ shellPid: 510 })], processTable(...chain), "darwin")).toBeUndefined();
  });

  it("does not loop on a process table with a cycle", () => {
    expect(findOwningTerminal(reviewSession({ pid: 500 }), [terminal({ shellPid: 100 })], processTable([500, 501], [501, 500]), "darwin")).toBeUndefined();
  });

  it("never guesses by folder when the process table says the session belongs elsewhere", () => {
    const table = processTable([500, 900]);

    expect(findOwningTerminal(reviewSession({ pid: 500 }), [terminal({ shellPid: 100 })], table, "darwin")).toBeUndefined();
  });

  it("ignores a terminal whose shell pid is not known yet", () => {
    expect(findOwningTerminal(reviewSession({ pid: 500 }), [terminal({ shellPid: undefined })], processTable([500, 100]), "darwin")).toBeUndefined();
  });

  describe("without a process table", () => {
    it("falls back to the only terminal opened in the session's clone for the same PR", () => {
      const terminals = [terminal({ key: "t1", prNumber: 11 }), terminal({ key: "t2", prNumber: 12 }), terminal({ key: "t3", cwd: "/home/dev/other" })];

      expect(findOwningTerminal(reviewSession({}), terminals, undefined, "linux")?.key).toBe("t2");
    });

    it("matches no terminal when two fit", () => {
      const terminals = [terminal({ key: "t1" }), terminal({ key: "t2" })];

      expect(findOwningTerminal(reviewSession({}), terminals, undefined, "linux")).toBeUndefined();
    });

    it("compares folders without case and with either separator on Windows", () => {
      const windowsSession = reviewSession({ clonePath: "C:\\Dev\\Acme" });
      const terminals = [terminal({ cwd: "c:/dev/acme/" })];

      expect(findOwningTerminal(windowsSession, terminals, undefined, "win32")?.key).toBe("t1");
      expect(findOwningTerminal(windowsSession, terminals, undefined, "linux")).toBeUndefined();
    });
  });
});

describe("buildOverviewRows", () => {
  const noPrs: Array<{ repo: string; number: number; title: string }> = [];

  it("shows a review terminal with the status of the session running in it", () => {
    const rows = buildOverviewRows({
      terminals: [terminal({ key: "t1", shellPid: 100 })],
      sessions: [reviewSession({ pid: 500, status: "idle", statusUpdatedAt: 1000 })],
      processTable: processTable([500, 100]),
      platform: "darwin",
      isProcessAlive: alwaysAlive,
      prs: [{ repo: "Acme/App", number: 12, title: "Fix the thing" }],
    });

    expect(rows).toEqual([
      {
        key: "t1",
        group: "terminal",
        label: "acme/app #12",
        detail: "Fix the thing",
        status: "idle",
        statusSince: 1000,
        worktreePath: "/home/dev/acme/.claude/worktrees/pr-12",
        isFocusable: true,
      },
    ]);
  });

  it("keeps a review terminal with no session, pointing at the worktree Claude would use", () => {
    const [row] = buildOverviewRows({ terminals: [terminal({})], sessions: [], processTable: processTable(), platform: "darwin", isProcessAlive: alwaysAlive, prs: noPrs });

    expect(row).toMatchObject({
      group: "terminal",
      status: "no session",
      statusSince: undefined,
      detail: undefined,
      worktreePath: "/home/dev/acme/.claude/worktrees/pr-12",
      isFocusable: true,
    });
  });

  it("builds the worktree path of a session-less terminal with the platform's separator", () => {
    const [row] = buildOverviewRows({ terminals: [terminal({ cwd: "C:\\dev\\acme" })], sessions: [], processTable: undefined, platform: "win32", isProcessAlive: alwaysAlive, prs: noPrs });

    expect(row.worktreePath).toBe("C:\\dev\\acme\\.claude\\worktrees\\pr-12");
  });

  it("has no path for a session-less terminal whose folder is unknown", () => {
    const [row] = buildOverviewRows({ terminals: [terminal({ cwd: undefined })], sessions: [], processTable: undefined, platform: "darwin", isProcessAlive: alwaysAlive, prs: noPrs });

    expect(row.worktreePath).toBeUndefined();
  });

  it("lists a session with no terminal here in its own group, never focusable and never with a PR title", () => {
    const rows = buildOverviewRows({
      terminals: [],
      sessions: [reviewSession({ pid: 500, clonePath: "/home/dev/app", worktreePath: "/home/dev/app/.claude/worktrees/pr-12" })],
      processTable: processTable([500, 900]),
      platform: "darwin",
      isProcessAlive: alwaysAlive,
      prs: [{ repo: "acme/app", number: 12, title: "Fix the thing" }],
    });

    expect(rows).toEqual([
      {
        key: "session:500",
        group: "session",
        label: "app pr-12",
        detail: "not launched from this window",
        status: "busy",
        statusSince: undefined,
        worktreePath: "/home/dev/app/.claude/worktrees/pr-12",
        isFocusable: false,
      },
    ]);
  });

  it("drops a session left behind by a dead process when there is no process table", () => {
    const [row] = buildOverviewRows({
      terminals: [terminal({})],
      sessions: [reviewSession({ pid: 500, status: "busy" })],
      processTable: undefined,
      platform: "win32",
      isProcessAlive: () => false,
      prs: noPrs,
    });

    expect(row.status).toBe("no session");
  });

  it("drops a session whose pid no longer is the process that wrote the file", () => {
    const rows = buildOverviewRows({ terminals: [], sessions: [reviewSession({ pid: 500 })], processTable: processTable([501, 1]), platform: "darwin", isProcessAlive: alwaysAlive, prs: noPrs });

    expect(rows).toEqual([]);
  });

  it("shows the newest session when two run under the same terminal", () => {
    const [row] = buildOverviewRows({
      terminals: [terminal({ shellPid: 100 })],
      sessions: [reviewSession({ pid: 500, status: "idle", startedAt: 1 }), reviewSession({ pid: 501, status: "busy", startedAt: 2 })],
      processTable: processTable([500, 100], [501, 100]),
      platform: "darwin",
      isProcessAlive: alwaysAlive,
      prs: noPrs,
    });

    expect(row.status).toBe("busy");
  });

  it("shows the session closest to the shell when a helper Claude runs under the review session", () => {
    const [row] = buildOverviewRows({
      terminals: [terminal({ shellPid: 100 })],
      sessions: [reviewSession({ pid: 500, status: "idle", startedAt: 1 }), reviewSession({ pid: 501, status: "busy", startedAt: 2 })],
      // 300 is a wrapper between the shell and the review session; 501 was started by the review session
      processTable: processTable([300, 100], [500, 300], [501, 500]),
      platform: "darwin",
      isProcessAlive: alwaysAlive,
      prs: noPrs,
    });

    expect(row.status).toBe("idle");
  });

  it("shows the oldest session when several fit the same terminal and there is no process table", () => {
    const [row] = buildOverviewRows({
      terminals: [terminal({})],
      // without ancestry nothing tells the review from a helper Claude started later in its worktree
      sessions: [reviewSession({ pid: 501, status: "busy", startedAt: 2 }), reviewSession({ pid: 500, status: "idle", startedAt: 1 })],
      processTable: undefined,
      platform: "win32",
      isProcessAlive: alwaysAlive,
      prs: noPrs,
    });

    expect(row.status).toBe("idle");
  });

  it("lists a review running elsewhere once when a helper Claude runs under it", () => {
    const rows = buildOverviewRows({
      terminals: [],
      sessions: [reviewSession({ pid: 600, status: "idle", startedAt: 1 }), reviewSession({ pid: 601, status: "busy", startedAt: 2 })],
      // 300 is a wrapper between the review session and the helper it started
      processTable: processTable([600, 9], [300, 600], [601, 300]),
      platform: "darwin",
      isProcessAlive: alwaysAlive,
      prs: noPrs,
    });

    expect(rows.map((row) => [row.key, row.status])).toEqual([["session:600", "idle"]]);
  });

  it("keeps a review started from inside the review of another pull request", () => {
    const otherReview = reviewSession({ pid: 601, cwd: "/home/dev/acme/.claude/worktrees/pr-13", worktreePath: "/home/dev/acme/.claude/worktrees/pr-13", prNumber: 13 });
    const rows = buildOverviewRows({
      terminals: [],
      sessions: [reviewSession({ pid: 600 }), otherReview],
      processTable: processTable([600, 9], [601, 600]),
      platform: "darwin",
      isProcessAlive: alwaysAlive,
      prs: noPrs,
    });

    expect(rows.map((row) => row.key)).toEqual(["session:600", "session:601"]);
  });

  describe("a session of another pull request under a review terminal", () => {
    const otherReview = reviewSession({
      pid: 601,
      status: "busy",
      cwd: "/home/dev/acme/.claude/worktrees/pr-13",
      worktreePath: "/home/dev/acme/.claude/worktrees/pr-13",
      prNumber: 13,
    });
    const hostedRow = ["session:601", "busy", "running in the terminal of another review", "/home/dev/acme/.claude/worktrees/pr-13", false];

    function summarise(rows: ReturnType<typeof buildOverviewRows>): unknown[][] {
      return rows.map((row) => [row.key, row.status, row.detail, row.worktreePath, row.isFocusable]);
    }

    it("gets its own row when it was started from inside the terminal's review", () => {
      const rows = buildOverviewRows({
        terminals: [terminal({ shellPid: 100 })],
        sessions: [reviewSession({ pid: 500, status: "idle" }), otherReview],
        processTable: processTable([500, 100], [601, 500]),
        platform: "darwin",
        isProcessAlive: alwaysAlive,
        prs: noPrs,
      });

      expect(summarise(rows)).toEqual([["t1", "idle", undefined, "/home/dev/acme/.claude/worktrees/pr-12", true], hostedRow]);
    });

    it("never lends its state or path to the terminal's row", () => {
      const rows = buildOverviewRows({
        terminals: [terminal({ shellPid: 100, cwd: "/home/dev/acme" })],
        sessions: [otherReview],
        processTable: processTable([601, 100]),
        platform: "darwin",
        isProcessAlive: alwaysAlive,
        prs: [{ repo: "acme/app", number: 12, title: "Fix the thing" }],
      });

      expect(summarise(rows)).toEqual([["t1", "no session", "Fix the thing", "/home/dev/acme/.claude/worktrees/pr-12", true], hostedRow]);
    });
  });

  it("orders terminals before other sessions, then by label, then by start time", () => {
    const rows = buildOverviewRows({
      terminals: [terminal({ key: "t2", repo: "acme/zeta", prNumber: 3, shellPid: 2 }), terminal({ key: "t1", repo: "acme/app", prNumber: 12, shellPid: 1 })],
      sessions: [
        reviewSession({ pid: 700, clonePath: "/x/beta", startedAt: 2 }),
        reviewSession({ pid: 600, clonePath: "/x/beta", startedAt: 1 }),
        reviewSession({ pid: 800, clonePath: "/x/alpha" }),
      ],
      processTable: processTable([600, 9], [700, 9], [800, 9]),
      platform: "darwin",
      isProcessAlive: alwaysAlive,
      prs: noPrs,
    });

    expect(rows.map((row) => row.key)).toEqual(["t1", "t2", "session:800", "session:600", "session:700"]);
  });
});

describe("formatAge", () => {
  const now = 10_000_000_000;

  it("has no text without a timestamp", () => {
    expect(formatAge(undefined, now)).toBe("");
  });

  it("rounds down to minutes, hours and days", () => {
    expect(formatAge(now - 20_000, now)).toBe("<1m");
    expect(formatAge(now - 12 * 60_000 - 59_000, now)).toBe("12m");
    expect(formatAge(now - 60 * 60_000, now)).toBe("1h");
    expect(formatAge(now - 47 * 60 * 60_000, now)).toBe("1d");
  });

  it("does not go negative when the clock of the writer is ahead", () => {
    expect(formatAge(now + 5_000, now)).toBe("<1m");
  });
});
