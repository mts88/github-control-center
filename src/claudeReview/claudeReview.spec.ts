import { describe, expect, it, vi } from "vitest";
import type { IPullRequest } from "../core/types";
import { buildReviewCommandLine, startClaudeReview, type IClaudeReviewDeps } from "./claudeReview";
import type { LocalCloneResult } from "./localClone";

const REVIEWER_NOTE =
  "You are reviewing pull request #12 as a reviewer, not as its author. Report findings only: do not modify, commit or push code.";
const VERIFICATION_NOTE =
  "Treat the findings of the code review as candidates. Before presenting them, unless the review already verified them, hand the whole list to one fresh subagent that gets each claim and its file location but not your reasoning, works read-only, reads the actual code and tries to refute each claim. Then present every finding with a verdict - confirmed, downgraded or refuted - and the file and line that support the verdict. Keep refuted findings in the list.";
const COMMENT_DRAFT_NOTE =
  "For every confirmed or downgraded finding, also draft the comment to leave on the pull request, in the language the pull request is written in: friendly, constructive and brief. Do not post anything to GitHub: the drafts stay in this session.";
const SHELL_UNSAFE_PATTERN = /["$`\\!%\n]/;
const MAX_LINE_LENGTH = 1000;
const MISSING_CLI_MESSAGE = "Claude Code CLI not found. Check the githubControlCenter.ai.claude.command setting.";

function expectedLine(binary: string, notes: string = VERIFICATION_NOTE): string {
  return `${binary} --worktree "#12" --append-system-prompt "${notes}" "/code-review 12"`;
}

function buildPr(overrides: Partial<IPullRequest> = {}): IPullRequest {
  return {
    id: "pr1",
    number: 12,
    title: "A title",
    url: "https://github.com/owner/repo/pull/12",
    repo: "owner/repo",
    author: "octocat",
    isDraft: false,
    createdAt: "2026-01-01T00:00:00Z",
    ciState: "NONE",
    reviewDecision: null,
    viewerReviewState: null,
    headRefName: "feature",
    baseRefOid: "base-oid",
    headRefOid: "head-oid",
    isCrossRepository: false,
    viewerDidAuthor: false,
    ...overrides,
  };
}

interface IBuildDepsOptions {
  backend?: string;
  aiDetected?: boolean;
  clone?: LocalCloneResult | Error;
}

function buildDeps(options: IBuildDepsOptions = {}) {
  const clone = options.clone ?? { kind: "found", path: "/code/repo" };
  return {
    aiConfig: vi.fn(() => ({ backend: options.backend ?? "claude-code", command: "claude" })),
    detectAi: vi.fn(async () => options.aiDetected ?? true),
    findLocalClone: vi.fn(async () => {
      if (clone instanceof Error) {
        throw clone;
      }
      return clone;
    }),
    openTerminal: vi.fn(),
    notifyError: vi.fn(),
  } satisfies IClaudeReviewDeps;
}

describe("buildReviewCommandLine", () => {
  it("builds the worktree and review command with the verification note for the author's own PR", () => {
    expect(buildReviewCommandLine("claude", 12, false)).toBe(expectedLine("claude"));
  });

  it("sends the reviewer, verification and comment draft notes in that order when reviewing someone else's PR", () => {
    expect(buildReviewCommandLine("claude", 12, true)).toBe(
      expectedLine("claude", `${REVIEWER_NOTE} ${VERIFICATION_NOTE} ${COMMENT_DRAFT_NOTE}`),
    );
  });

  it.each([true, false])("keeps the appended system prompt safe to type inside double quotes (asReviewer: %s)", (asReviewer) => {
    const line = buildReviewCommandLine("claude", 12, asReviewer);
    const appendedPrompt = line.slice(line.indexOf('--append-system-prompt "') + '--append-system-prompt "'.length, line.lastIndexOf('" "/code-review'));

    expect(appendedPrompt).toContain(VERIFICATION_NOTE);
    expect(appendedPrompt).not.toMatch(SHELL_UNSAFE_PATTERN);
    expect(line.length).toBeLessThan(MAX_LINE_LENGTH);
  });

  it("quotes a command path containing spaces", () => {
    expect(buildReviewCommandLine("/opt/my tools/claude", 12, false)).toBe(expectedLine('"/opt/my tools/claude"'));
  });

  it.each(["/Users/o'brien/bin/claude", "/opt/tools(x86)/claude", "/opt/a&b/claude", "/opt/a;b/claude"])(
    "quotes a command path holding the shell metacharacter in %s",
    (command) => {
      expect(buildReviewCommandLine(command, 12, false)).toBe(expectedLine(`"${command}"`));
    },
  );

  it.each(["C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd", "~/.local/bin/claude", "/opt/claude-2.1/bin/claude", "claude"])(
    "leaves the plain command path %s unquoted (a quoted command breaks PowerShell)",
    (command) => {
      expect(buildReviewCommandLine(command, 12, false)).toBe(expectedLine(command));
    },
  );
});

describe("startClaudeReview", () => {
  it("opens a terminal in the clone with the reviewer command on someone else's PR", async () => {
    const deps = buildDeps();

    await startClaudeReview(buildPr({ viewerDidAuthor: false }), deps);

    expect(deps.detectAi).toHaveBeenCalledWith("claude");
    expect(deps.findLocalClone).toHaveBeenCalledWith("owner/repo");
    expect(deps.openTerminal).toHaveBeenCalledWith("Claude review · owner/repo#12", "/code/repo", buildReviewCommandLine("claude", 12, true));
    expect(deps.notifyError).not.toHaveBeenCalled();
  });

  it("sends only the verification note on the viewer's own PR", async () => {
    const deps = buildDeps();

    await startClaudeReview(buildPr({ viewerDidAuthor: true }), deps);

    expect(deps.openTerminal).toHaveBeenCalledWith("Claude review · owner/repo#12", "/code/repo", buildReviewCommandLine("claude", 12, false));
  });

  it("refuses cross-fork pull requests", async () => {
    const deps = buildDeps();

    await startClaudeReview(buildPr({ isCrossRepository: true }), deps);

    expect(deps.notifyError).toHaveBeenCalledWith("Review with Claude is not supported for cross-fork PRs.");
    expect(deps.detectAi).not.toHaveBeenCalled();
    expect(deps.findLocalClone).not.toHaveBeenCalled();
    expect(deps.openTerminal).not.toHaveBeenCalled();
  });

  it("reports a missing CLI", async () => {
    const deps = buildDeps({ aiDetected: false });

    await startClaudeReview(buildPr(), deps);

    expect(deps.notifyError).toHaveBeenCalledWith(MISSING_CLI_MESSAGE);
    expect(deps.findLocalClone).not.toHaveBeenCalled();
    expect(deps.openTerminal).not.toHaveBeenCalled();
  });

  it("reports an unsupported backend", async () => {
    const deps = buildDeps({ backend: "other" });

    await startClaudeReview(buildPr(), deps);

    expect(deps.notifyError).toHaveBeenCalledWith(MISSING_CLI_MESSAGE);
    expect(deps.detectAi).not.toHaveBeenCalled();
    expect(deps.openTerminal).not.toHaveBeenCalled();
  });

  it("does nothing when clone selection is cancelled", async () => {
    const deps = buildDeps({ clone: { kind: "cancelled" } });

    await startClaudeReview(buildPr(), deps);

    expect(deps.openTerminal).not.toHaveBeenCalled();
    expect(deps.notifyError).not.toHaveBeenCalled();
  });

  it("explains an origin mismatch", async () => {
    const deps = buildDeps({ clone: { kind: "mismatch", path: "/x/y", origin: "https://github.com/other/x.git" } });

    await startClaudeReview(buildPr(), deps);

    expect(deps.notifyError).toHaveBeenCalledWith(
      "/x/y is not a clone of owner/repo (origin: https://github.com/other/x.git). Review with Claude needs a clone whose origin remote is the pull request's repository.",
    );
    expect(deps.openTerminal).not.toHaveBeenCalled();
  });

  it("explains a picked folder without an origin", async () => {
    const deps = buildDeps({ clone: { kind: "mismatch", path: "/plain", origin: undefined } });

    await startClaudeReview(buildPr(), deps);

    expect(deps.notifyError).toHaveBeenCalledWith(
      "/plain is not a clone of owner/repo (origin: none). Review with Claude needs a clone whose origin remote is the pull request's repository.",
    );
  });

  it("reports a clone lookup failure", async () => {
    const deps = buildDeps({ clone: new Error("spawn git ENOENT") });

    await startClaudeReview(buildPr(), deps);

    expect(deps.notifyError).toHaveBeenCalledWith("Could not locate a local clone: spawn git ENOENT");
    expect(deps.openTerminal).not.toHaveBeenCalled();
  });
});
