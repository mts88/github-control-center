import { describe, expect, it } from "vitest";
import { findOwningTerminal, isSameProcess, parseSession, toReviewSession } from "./reviewSessions";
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

    expect(isSameProcess(session({ pid: 500, procStart: "Tue Dec 29 09:12:23 2026" }), table)).toBe(true);
  });

  it("ignores the padding ps puts in front of a one-digit day", () => {
    const table = processTable([500, 100, "Wed Dec  9 09:12:23 2026"]);

    expect(isSameProcess(session({ pid: 500, procStart: "Wed Dec 9 09:12:23 2026" }), table)).toBe(true);
  });

  it("is false when the pid is gone", () => {
    expect(isSameProcess(session({ pid: 500 }), processTable([501, 100]))).toBe(false);
  });

  it("is false when the pid was reused by a process started at another time", () => {
    const table = processTable([500, 100, "Wed Dec 30 18:00:00 2026"]);

    expect(isSameProcess(session({ pid: 500, procStart: "Tue Dec 29 09:12:23 2026" }), table)).toBe(false);
  });

  it("trusts the pid alone when the file has no start time", () => {
    expect(isSameProcess(session({ pid: 500, procStart: undefined }), processTable([500, 100]))).toBe(true);
  });

  it("takes the session as alive when the process table could not be read", () => {
    expect(isSameProcess(session({ pid: 500 }), undefined)).toBe(true);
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
