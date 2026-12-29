import { describe, expect, it } from "vitest";
import { parseSession, toReviewSession } from "./reviewSessions";
import type { IClaudeSession } from "./reviewSessions";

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
