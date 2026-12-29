import { toErrorMessage } from "../core/errors";
import type { IPullRequest } from "../core/types";
import type { LocalCloneResult } from "./localClone";

export interface IClaudeReviewDeps {
  aiConfig(): { backend: string; command: string };
  detectAi(command: string): Promise<boolean>;
  findLocalClone(repo: string): Promise<LocalCloneResult>;
  openTerminal(name: string, cwd: string, commandLine: string): void;
  notifyError(message: string): void;
}

const CLAUDE_BACKEND = "claude-code";
// characters no supported shell treats specially in a command word
const PLAIN_COMMAND_PATTERN = /^[\w./\\:@~+-]+$/;
// typed inside double quotes into five shells: no double quote, $, backtick, backslash, ! or %. Kept short on purpose:
// a macOS terminal still in canonical mode drops a typed line of 1024 bytes or more (the spec enforces both)
const VERIFICATION_NOTE =
  "Findings are candidates: unless the review already verified them, have one fresh read-only subagent, given each claim and its location but not your reasoning, try to refute them against the code. Then list them all, refuted ones too, with file, line and verdict: confirmed, downgraded or refuted.";
const PROBLEM_ONLY_NOTE = "State each problem and why it matters, and no fix unless the user asks: the author decides that.";
const THREAD_NOTE = "Skip any finding a review thread already covers, resolved or not.";
const COMMENT_DRAFT_NOTE =
  "For each confirmed or downgraded finding draft a friendly, brief comment in the pull request's language. Post nothing on your own: comment, approve or request changes only when the user asks.";
const MISSING_CLI_MESSAGE = "Claude Code CLI not found. Check the githubControlCenter.ai.claude.command setting.";

const TERMINAL_NAME_PREFIX = "Claude review · ";
const TERMINAL_NAME_PATTERN = /^Claude review · ([^/\s]+\/[^/\s#]+)#(\d+)$/;

/** The name of a review terminal. The review overview finds the review shells of a window by parsing it back. */
export function formatReviewTerminalName(repo: string, prNumber: number): string {
  return `${TERMINAL_NAME_PREFIX}${repo}#${prNumber}`;
}

/** undefined for any terminal `startClaudeReview` did not name (a renamed review terminal included). */
export function parseReviewTerminalName(name: string): { repo: string; prNumber: number } | undefined {
  const match = TERMINAL_NAME_PATTERN.exec(name);
  return match ? { repo: match[1], prNumber: Number(match[2]) } : undefined;
}

/** The header text of the "Claude Reviews" view: how many review shells this window has, "" for none. */
export function describeReviewShells(terminalNames: readonly string[]): string {
  const count = terminalNames.filter((name) => parseReviewTerminalName(name) !== undefined).length;
  if (count === 0) {
    return "";
  }
  return count === 1 ? "1 shell open" : `${count} shells open`;
}

/**
 * The line typed into the user's shell. Double quotes only, so the arguments are valid in bash,
 * zsh, fish, PowerShell and cmd. Nothing fetched from GitHub but the numeric PR number ever reaches it.
 * The notes travel as a system prompt, not after /code-review: the skill reads the rest of its line as the review target.
 */
export function buildReviewCommandLine(command: string, prNumber: number, asReviewer: boolean): string {
  // ponytail: a quoted binary works everywhere but PowerShell (it needs `& "..."`, invalid elsewhere), so only a path
  // that needs quotes gets them. Backslashes stay bare for that reason (Git Bash eats them) and a double quote, `$`
  // or backtick is not escaped — the user's own machine-scoped setting; all documented in the README
  const binary = PLAIN_COMMAND_PATTERN.test(command) ? command : `"${command}"`;
  const reviewerNote = `You review pull request #${prNumber} as a reviewer, not its author: never modify, commit or push code.`;
  const sharedNotes = `${VERIFICATION_NOTE} ${PROBLEM_ONLY_NOTE} ${THREAD_NOTE}`;
  const notes = asReviewer ? `${reviewerNote} ${sharedNotes} ${COMMENT_DRAFT_NOTE}` : sharedNotes;
  return `${binary} --worktree "#${prNumber}" --append-system-prompt "${notes}" "/code-review ${prNumber}"`;
}

async function locateClone(pr: IPullRequest, deps: IClaudeReviewDeps): Promise<string | undefined> {
  let clone: LocalCloneResult;
  try {
    clone = await deps.findLocalClone(pr.repo);
  } catch (error) {
    deps.notifyError(`Could not locate a local clone: ${toErrorMessage(error)}`);
    return undefined;
  }
  if (clone.kind === "mismatch") {
    deps.notifyError(
      `${clone.path} is not a clone of ${pr.repo} (origin: ${clone.origin ?? "none"}). Review with Claude needs a clone whose origin remote is the pull request's repository.`,
    );
    return undefined;
  }
  return clone.kind === "found" ? clone.path : undefined;
}

/** Opens a terminal in the local clone of the PR's repository with Claude Code reviewing the PR in a worktree. */
export async function startClaudeReview(pr: IPullRequest, deps: IClaudeReviewDeps): Promise<void> {
  if (pr.isCrossRepository) {
    // Claude fetches pull/N/head into a clone the user already trusts: a stranger's .claude/ settings would load unprompted
    deps.notifyError("Review with Claude is not supported for cross-fork PRs.");
    return;
  }
  const { backend, command } = deps.aiConfig();
  const isCliAvailable = backend === CLAUDE_BACKEND && (await deps.detectAi(command));
  if (!isCliAvailable) {
    deps.notifyError(MISSING_CLI_MESSAGE);
    return;
  }
  const clonePath = await locateClone(pr, deps);
  if (clonePath === undefined) {
    return;
  }
  const asReviewer = !pr.viewerDidAuthor;
  deps.openTerminal(formatReviewTerminalName(pr.repo, pr.number), clonePath, buildReviewCommandLine(command, pr.number, asReviewer));
}
