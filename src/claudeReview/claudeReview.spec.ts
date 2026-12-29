import { describe, expect, it, vi } from "vitest";
import type { IPullRequest } from "../core/types";
import {
  buildReviewCommandLine,
  describeReviewShells,
  formatReviewTerminalName,
  parseReviewTerminalName,
  startClaudeReview,
  type IClaudeReviewDeps,
} from "./claudeReview";
import type { LocalCloneResult } from "./localClone";

const REVIEWER_NOTE =
  "You review pull request #12 as a reviewer, not its author: never modify, commit or push code.";
const VERIFICATION_NOTE =
  "Findings are candidates: unless the review already verified them, have one fresh read-only subagent, given each claim and its location but not your reasoning, try to refute them against the code. Then list them all, refuted ones too, with file, line and verdict: confirmed, downgraded or refuted.";
const PROBLEM_ONLY_NOTE = "State each problem and why it matters, and no fix unless the user asks: the author decides that.";
const THREAD_NOTE = "Skip any finding a review thread already covers, resolved or not.";
const COMMENT_DRAFT_NOTE =
  "For each confirmed or downgraded finding draft a friendly, brief comment in the pull request's language. Post nothing on your own: comment, approve or request changes only when the user asks.";
const SHELL_UNSAFE_PATTERN = /["$`\\!%\n]/;
// a macOS terminal still in canonical mode (shell not ready yet) drops a typed line of 1024 bytes or more
const CANONICAL_MODE_LINE_LIMIT = 1024;
const LONG_COMMAND_PATH = `/opt/my tools/${"a".repeat(186)}`;
const HIGH_PR_NUMBER = 99999;
const MISSING_CLI_MESSAGE = "Claude Code CLI not found. Check the githubControlCenter.ai.claude.command setting.";

function expectedLine(binary: string, notes: string = `${VERIFICATION_NOTE} ${PROBLEM_ONLY_NOTE} ${THREAD_NOTE}`): string {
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
  it("builds the worktree and review command with the verification, problem-only and thread notes for the author's own PR", () => {
    expect(buildReviewCommandLine("claude", 12, false)).toBe(expectedLine("claude"));
  });

  it("sends the reviewer, verification, problem-only, thread and comment draft notes in that order when reviewing someone else's PR", () => {
    expect(buildReviewCommandLine("claude", 12, true)).toBe(
      expectedLine("claude", `${REVIEWER_NOTE} ${VERIFICATION_NOTE} ${PROBLEM_ONLY_NOTE} ${THREAD_NOTE} ${COMMENT_DRAFT_NOTE}`),
    );
  });

  it.each([true, false])("keeps the appended system prompt safe to type inside double quotes (asReviewer: %s)", (asReviewer) => {
    const line = buildReviewCommandLine("claude", 12, asReviewer);
    const appendedPrompt = line.slice(line.indexOf('--append-system-prompt "') + '--append-system-prompt "'.length, line.lastIndexOf('" "/code-review'));

    expect(appendedPrompt).toContain(VERIFICATION_NOTE);
    expect(appendedPrompt).not.toMatch(SHELL_UNSAFE_PATTERN);
  });

  it("stays under the canonical-mode line limit with a 200-character command path and a five-digit PR number", () => {
    const line = buildReviewCommandLine(LONG_COMMAND_PATH, HIGH_PR_NUMBER, true);

    expect(LONG_COMMAND_PATH).toHaveLength(200);
    expect(Buffer.byteLength(line)).toBeLessThan(CANONICAL_MODE_LINE_LIMIT);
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

describe("review terminal name", () => {
  it("reads back the repository and PR number it was built from", () => {
    const name = formatReviewTerminalName("owner/repo", 12);

    expect(name).toBe("Claude review · owner/repo#12");
    expect(parseReviewTerminalName(name)).toEqual({ repo: "owner/repo", prNumber: 12 });
  });

  it("handles repository names with dots, dashes and underscores", () => {
    expect(parseReviewTerminalName(formatReviewTerminalName("Some-Org/my_repo.js", 2152))).toEqual({ repo: "Some-Org/my_repo.js", prNumber: 2152 });
  });

  it("does not recognise other terminals", () => {
    expect(parseReviewTerminalName("zsh")).toBeUndefined();
    expect(parseReviewTerminalName("Claude review · owner/repo")).toBeUndefined();
    expect(parseReviewTerminalName("Claude review · owner/repo#12 (2)")).toBeUndefined();
    expect(parseReviewTerminalName("My Claude review · owner/repo#12")).toBeUndefined();
    expect(parseReviewTerminalName("Claude review · repo#12")).toBeUndefined();
  });
});

describe("describeReviewShells", () => {
  it("counts only the terminals named as review shells", () => {
    const names = ["zsh", formatReviewTerminalName("owner/repo", 12), "node", formatReviewTerminalName("owner/other", 7)];

    expect(describeReviewShells(names)).toBe("2 shells open");
  });

  it("uses the singular for one shell", () => {
    expect(describeReviewShells([formatReviewTerminalName("owner/repo", 12)])).toBe("1 shell open");
  });

  it("says nothing when there is none", () => {
    expect(describeReviewShells(["zsh"])).toBe("");
    expect(describeReviewShells([])).toBe("");
  });
});
