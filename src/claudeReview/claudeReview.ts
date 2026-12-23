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
const MISSING_CLI_MESSAGE = "Claude Code CLI not found. Check the githubControlCenter.ai.claude.command setting.";

/**
 * The line typed into the user's shell. Double quotes only, so the arguments are valid in bash,
 * zsh, fish, PowerShell and cmd. Nothing fetched from GitHub but the numeric PR number ever reaches it.
 */
export function buildReviewCommandLine(command: string, prNumber: number, asReviewer: boolean): string {
  // ponytail: a quoted binary works everywhere but PowerShell (it needs `& "..."`, invalid elsewhere), so only a path
  // that needs quotes gets them. Backslashes stay bare for that reason (Git Bash eats them) and a double quote, `$`
  // or backtick is not escaped — the user's own machine-scoped setting; all documented in the README
  const binary = PLAIN_COMMAND_PATTERN.test(command) ? command : `"${command}"`;
  const parts = [binary, "--worktree", `"#${prNumber}"`];
  if (asReviewer) {
    // travels as a system prompt, not after /code-review: the skill reads the rest of its line as the review target
    const reviewerNote = `You are reviewing pull request #${prNumber} as a reviewer, not as its author. Report findings only: do not modify, commit or push code.`;
    parts.push("--append-system-prompt", `"${reviewerNote}"`);
  }
  parts.push(`"/code-review ${prNumber}"`);
  return parts.join(" ");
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
  deps.openTerminal(`Claude review · ${pr.repo}#${pr.number}`, clonePath, buildReviewCommandLine(command, pr.number, asReviewer));
}
