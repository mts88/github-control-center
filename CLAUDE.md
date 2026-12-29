# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

**GitHub Control Center** (package `github-control-center`) is a personal VSCode extension acting as a control center for daily GitHub activity: PRs waiting for review, own PRs, badge count, toast notifications, and a GitHub-like PR page with actions. Internal identifiers (commands, views, settings) keep the `githubControlCenter.*` namespace — renaming them would break saved user settings for zero gain.

## Commands

```bash
yarn install      # Yarn 4 via .yarnrc.yml yarnPath — no corepack needed, binary lives in .yarn/releases/
yarn build        # Bundle src/extension.ts → dist/extension.js with esbuild
yarn watch        # esbuild watch mode
yarn typecheck    # tsc --noEmit (esbuild does not type-check)
yarn lint         # ESLint flat config (eslint.config.mjs), typescript-eslint
yarn test         # Vitest, single run
yarn test:watch   # Vitest watch mode
```

Run a single test file: `yarn vitest run src/github/github.spec.ts`.

Package + install locally:

```bash
yarn dlx @vscode/vsce package --no-dependencies
code --install-extension github-control-center-<version>.vsix
```

`--no-dependencies` is required: vsce's dependency scan uses Yarn 1 commands that Yarn 4 does not support, and the bundle has no runtime deps anyway.

## Commits & Releases

- Conventional Commits enforced by commitlint via the committed `.githooks/commit-msg` hook (`core.hooksPath` is set by the `postinstall` script — no husky).
- semantic-release runs on every push to `main` (`.github/workflows/release.yml`, config in `.releaserc.json`): commit-analyzer/notes (preset `conventionalcommits`) → changelog → npm bump (`npmPublish: false`) → vsce package via exec → git commit `chore(release): x.y.z [skip ci]` → GitHub Release with the vsix attached → the **same** vsix published to the VS Marketplace (`vsce publish --packagePath`) and Open VSX (`ovsx publish`).
- Marketplace tokens are env-only: the `VSCE_PAT` / `OVSX_PAT` repo secrets are read natively by the CLIs — never pass them as command-line arguments (they would leak into public Actions logs on failure). Both are validated up front by `verify-pat` exec `verifyConditionsCmd`s, so a missing/expired token fails the release before any tag, commit, or GitHub Release exists.
- Registry publish failure recovery: the GitHub Release (created first, by plugin order) always has the vsix — republish it manually with `yarn vsce publish --no-dependencies --packagePath <vsix>` / `yarn ovsx publish <vsix>`. Azure PATs expire (max ~1 year); renewal is the usual culprit. Unpublishing from either registry is destructive and cached downstream — never improvise it.
- The release workflow runs no lint/typecheck/test: quality gates run in PR CI (`ci.yml`), enforced by the `main` ruleset's required status check (`check`) with the strict up-to-date-branch policy — the tested tree is exactly the squash result. Don't re-add the steps to `release.yml`; if the gate needs changing, change the ruleset.
- The release commit is pushed over SSH with the `RELEASE_DEPLOY_KEY` deploy key (checkout `ssh-key` + `repositoryUrl` in `.releaserc.json`): the branch ruleset on `main` blocks direct `GITHUB_TOKEN` pushes, and GitHub Actions cannot be a ruleset bypass actor on personal repos — deploy keys can. GitHub API calls (the Release itself) still use `GITHUB_TOKEN`.
- **`version` in package.json and `CHANGELOG.md` are semantic-release-owned — never edit by hand.** Versions come from git tags, not from package.json.
- Plugin order in `.releaserc.json` is load-bearing: the changelog plugin and the npm bump must precede the vsce packaging (the Marketplace and Open VSX "Changelog" tabs render the `CHANGELOG.md` packaged inside the vsix — which is why `.vscodeignore` must not exclude it), which must precede the git commit; the registry-publish exec instances come **after** `@semantic-release/github` so the durable artifact (GitHub Release + vsix) exists before any marketplace is touched.
- `fix:` → patch, `feat:` → minor, breaking → major; other types release nothing.

## Testing

Vitest with specs co-located in `src/**/*.spec.ts`, one folder per domain (`github/`, `tree/`, `panel/`, `review/`, `brief/`, `claudeReview/`, `reviewSessions/`, `poll/`, `core/`) — `extension.ts` is the only file that stays at `src/`. The `vscode` module does not exist outside the extension host: `vitest.config.mts` aliases it to the minimal stub in `tests/vscode-mock.ts` (TreeItem, ThemeIcon, EventEmitter, …) — extend the stub when a test needs more of the API. The config file must keep the `.mts` extension (a `.ts` config is loaded as CJS and crashes on ESM-only deps). `fetch` is stubbed per-test with `vi.stubGlobal`.

Notification anti-spam logic lives in `poll/NewPrTracker.ts` (pure, no vscode imports) precisely so it stays testable — don't inline it back into `extension.ts`.

End-to-end verification stays manual: press `F5` in VSCode → Extension Development Host → check the "GitHub Control Center" activity bar icon (see `.vscode/launch.json`, which runs `npm: build` as preLaunchTask).

## Architecture

**Zero runtime dependencies** — keep it that way. HTTP uses the native `fetch`; auth uses VSCode's built-in GitHub authentication provider. Only devDeps: typescript, esbuild, @types/*, mermaid. One deliberate exception to "no vendored code": `mermaid` is a devDep whose prebuilt bundle is copied to `dist/mermaid.min.js` by `esbuild.js` and loaded **only inside the webview**, lazily, when a PR body contains a diagram — never a CDN (CSP stays nonce-only, PR content never leaves the machine).

The poll runs one cycle every 150s base interval plus manual refresh, self-rescheduling via a `setTimeout` chain rather than a fixed `setInterval` (`poll/PollScheduler.ts` + `pollCycle`/`scheduleNextPoll` in `extension.ts`): a pure `PollScheduler` doubles the delay on each consecutive fetch failure (capped ~20min, resets on the next success) — GitHub secondary rate limits back off instead of being hammered every 150s — and the cadence pauses while the VSCode window is unfocused (`onDidChangeWindowState`), resuming with an immediate catch-up refresh. Steps 1–5 are that data-flow pipeline; 6–13 are the feature subsystems it feeds.

### 1. Auth & session — `github/github.ts`

- `getSession()` wraps `vscode.authentication.getSession("github", ["repo", "read:org"], ...)`.
- The `repo` scope is **mandatory**: without it, PRs in private repositories are silently missing (the query succeeds and returns only public PRs).
- `read:org` is required by `Team.name` in the details query — without it the whole details fetch fails with a scope error.

### 2. Fetch — `github/github.ts` `fetchPullRequests()`

- **One** GraphQL request with three aliased searches:
  - `toReview` — `review-requested:@me` (GitHub already expands this to include team review requests).
  - `mine` — `author:@me`.
  - `reviewed` — `reviewed-by:@me -author:@me` (open PRs the user already reviewed whose request was consumed, including stale/dismissed approvals).
- `reviewed` is deduplicated by id against `toReview` (a re-requested PR matches both searches; the active request wins) and its survivors are tagged `isReviewedByMe`.
- `PR_FIELDS` includes `viewerLatestReview { state }` → `IPullRequest.viewerReviewState`.
- Capped at 100 results per section, no pagination.

### 3. Tree views — `tree/PrTreeProvider.ts`

- One provider instance per view — "To Review" → `githubControlCenter.toReview`, "Reviewed" → `githubControlCenter.reviewed`, "My PRs" → `githubControlCenter.mine` (three separate collapsible views in the container) — each rendering its PR list grouped by repo. The Reviewed view is contributed with `"when": "!config.githubControlCenter.toReview.hideReviewed"`, so its visibility is declarative — no context key, no code.
- Returns `[]` when signed out or when its list is empty so the per-view `viewsWelcome` entries in `package.json` show instead (sign-in prompt / empty state, switched by the `githubControlCenter.signedIn` context key).
- **PR rows** are collapsible: expanding lazily loads the PR's changed files through a ctor-injected loader (cached in `extension.ts` by `AsyncOidCache` keyed on `headRefOid` — a push invalidates naturally, the 150s poll re-hits the cache; the in-flight promise is the entry, so concurrent loads share one request and failures retry). Stable `id`s (PR id / `prId:path`) let expansion survive poll refreshes; loader failures render as a message row (user-initiated → visible, poll silence untouched).
- **File rows**: change-type icon, dirname description, diffstat tooltip, viewed checkbox, click → `githubControlCenter.openFileDiff`.
- **Two layouts** via `githubControlCenter.files.layout` (default `tree`):
  - `tree` — a directory hierarchy built by `tree/fileTree.ts` (pure trie builder, VSCode-explorer-style compaction of single-child folder chains — folder ids derive from the uncompacted `path`, never the display name), folders first, no dirname descriptions.
  - `flat` — the plain list.
  - Toggled from the views' overflow menu (`viewFilesAsTree`/`viewFilesAsList`, visibility switched by the `githubControlCenter.filesLayout` context key), which just writes the setting — the config listener re-renders.
- Folder rows carry **NO checkbox**: VSCode's automatic checkbox propagation would otherwise cascade a folder click into bulk viewed mutations.

### 4. Poll, badge & trackers — `extension.ts`

- Owns the poll timer, the badge (`toReviewView.badge`, counts only `toReview`), and the toasts.
- New-review-request detection is delegated to `poll/NewPrTracker.ts`; approved/changes-requested detection on own PRs to `poll/ReviewDecisionTracker.ts` (decision-level: `reviewDecision` is fetched in the poll's `PR_FIELDS`, no reviewer name).
- The fetched snapshot passes through `applyFilters` (`poll/filters.ts`, pure: `githubControlCenter.mutedRepos`, `githubControlCenter.toReview.hideDrafts`, `githubControlCenter.toReview.hideReviewed` — the latter empties the `reviewed` section) **before** providers, badge, and trackers.
- `partitionReviewed` (`poll/filters.ts`, pure) splits the filtered `reviewed` list: fresh approvals (`viewerReviewState === "APPROVED"` and not stale) fill the "Reviewed" view; everything else (`needsAttention`) stays in "To Review", which renders `[...toReview, ...needsAttention]` — reviewed rows after requested ones within each repo group, decorated with the viewer's review state ("you approved", "review stale" — also used for a stale approval, "you requested changes", "you commented", generic "reviewed" fallback for unknown states — the mapping in `tree/PrTreeProvider.ts` must stay total).
- Staleness is computed at poll time: `PR_FIELDS` fetches `viewerLatestReview { state commit { oid } submittedAt }` plus the head commit's `committedDate`, mapped to `IPullRequest.isViewerApprovalStale` through the same `isStaleApproval` rule the details panel uses (the poll uses only the head commit's date, not the details query's max-over-30 — deliberate, the node budget).
- `poll/ApprovalOverlay.ts` (pure, sibling of the trackers) makes an APPROVE move the PR to "Reviewed" immediately: recorded on mutation success (details composer and pending-review submit), applied to the raw snapshot at the top of `refresh()` so panel re-pointing, filters, providers, badge, and trackers see one coherent world; an entry survives GitHub's search-index lag and clears when the server confirms the approval or the head oid moves.
- Only `toReview` feeds `NewPrTracker`, so a reviewed→re-requested transition toasts as a new request — a stale approval sliding back into the To Review view never toasts.

### 5. Details panel — `panel/DetailsSession.ts` + `panel/PrDetailsPanel.ts` + `panel/PrDetailsHtml.ts`

- Clicking a PR runs `githubControlCenter.openPrDetails`: details are fetched on demand (`fetchPrDetails`, `node(id:)` GraphQL query) and rendered in a **single reused webview panel** (recreated if closed).
- `panel/DetailsSession.ts` owns the whole panel session — which PR is open, its details/brief pairing, the mutation/confirm-modal/composer guards, and the AI brief lifecycle — as a class with **no vscode import** (deps injected, mirroring `review/ReviewController.ts`), so it's unit-testable like the pure trackers; `extension.ts` only wires it up (construction, `detailsPanel.onMessage → session.handleMessage`, feeding it each poll snapshot). `panel/PrDetailsPanel.ts` is just the webview wrapper (creates/reveals the panel, posts messages); `panel/PrDetailsHtml.ts` is the pure renderer.
- **Silent refresh** (`refreshOpenDetails`): while the panel is visible, each poll cycle re-fetches the open PR — skipped while the composer holds text or a mutation is in flight; sequence counter read passively (a user click mid-fetch always wins); failures logged to the OutputChannel with the last good render kept; unchanged snapshots skipped (a full HTML replace resets scroll — the webview persists scroll position per PR via `setState`).
- Each successful mutation additionally schedules one delayed catch-up refresh (3s) because GitHub reads lag behind writes (search index, review decision).
- **The page** (GitHub-like): header with state pill; conversation timeline (issue comments + review summaries + commits, chronological — consecutive commits collapse into one compact avatar+list group, capped at the last 30); merge box (review decision, checks, mergeable, merge button with repo-allowed methods); composer (Comment / Approve / Request changes); sidebar (reviewers — a stale approval is flagged "· stale" in yellow via `isStaleApproval`, the single rule shared with the Approve-button guard: non-head commit oid OR `submittedAt` older than the newest `committedDate`, because a force-push re-pins `latestReviews.commit` to the new head — labels with GitHub colors, aggregate diffstat linking to the files tab — no per-file list by design).
- All bodies use GitHub's `bodyHTML` — pre-rendered and sanitized server-side, which is how the zero-deps rule survives without a markdown parser.
- `panel/PrDetailsHtml.ts` is **pure** (no vscode import) so the whole rendering is unit-testable.
- Inline code review threads are deliberately **NOT** rendered (the heavy part of the GitHub PR extension) — reviews link "N comments on files" to GitHub instead.

### 6. Mutations — `github/github.ts`

- `addPrComment` (`addComment`).
- `submitPrReview` (`addPullRequestReview` APPROVE / REQUEST_CHANGES — request changes requires a body, GitHub rule). The composer only takes this path when no pending review exists: with one, all three composer buttons submit the pending review instead (`submitPendingReview`, GitHub "Finish your review" parity — a second `addPullRequestReview` would be rejected, one pending review per user per PR). Detection is two-source with registry precedence: `ReviewController.getKnownPendingReviewId` (tri-state — `undefined` means this window never loaded threads) wins when it has a snapshot, the details query's `pendingReviews` alias (`IPrDetails.pendingReviewCommentCount`, also feeds the composer banner) covers cross-window/pre-reload pending reviews.
- `mergePr` (`mergePullRequest`, method validated against repo-allowed set).
- `markPrReadyForReview` (own open drafts only, no confirmation modal — it is reversible).
- `updatePrBranch` (`updatePullRequestBranch` with `updateMethod` REBASE or MERGE — the preselected one comes from `githubControlCenter.updateBranch.defaultMethod`, REBASE out of the box, offered when the PR branch is behind base — detected via `baseRef.compare(headRef).behindBy`, NOT `mergeStateStatus`: that field only reports `BEHIND` under strict branch protection and shows `BLOCKED` otherwise).

### 7. Tree row context menu — `view/item/context`

- Copy PR URL; Copy Branch Name (`headRefName` is fetched in `PR_FIELDS`); Mute Repository / Mute Organization (append to `githubControlCenter.mutedRepos` at Global target; the config listener does the refresh).
- Inline row icons: checkout (`githubControlCenter.checkoutPr`, `$(git-branch)`) and open in browser.
- The row checkout cannot detect fork PRs (no `headRepository` in the poll) — it just fails with the git error toast.

### 8. Muting — `poll/muting.ts` (pure)

- `mutedRepos` entries are `owner/repo` (one repo) or `owner` / `owner/*` (whole organization), case-insensitive — `isRepoMuted` is the single matcher.
- `githubControlCenter.manageMutedRepos` (command palette + view overflow menu) opens a QuickPick that lists muted entries (pick to unmute) and known repos from the last raw pre-filter snapshot (pick to mute), live-searches GitHub repositories while typing (250ms debounce, ≥3 chars, silent failures), and offers a "mute everything from X" org item for slash-less input.

### 9. Checkout — `extension.ts`, webview `checkout` message

- Uses the built-in `vscode.git` extension API (minimal `IGitExtension` interface, no dependency): finds the workspace repository whose remote URL contains the PR repo, `fetch` + `checkout(headRefName)` (git DWIM creates the tracking branch); the git plumbing stays in `extension.ts`, injected into `DetailsSession` as the `checkout` dep.
- Cross-fork PRs are rejected with an error toast by design.
- All actions go through modal confirmations (except plain comments — but a comment while a pending review exists submits that review, publishes its drafts, and is therefore confirmed; the Approve / Request changes confirmation says so too on that path) and an in-flight guard in `DetailsSession`; success → toast + list refresh + panel re-fetch, failure → error toast + webview buttons re-enabled via the `reenable` message (keeps the typed comment alive).
- `reenable` restores exactly the buttons `send()` froze — never buttons rendered disabled by design (brief pending/done) — and is never posted while a mutation is in flight.

### 10. Code review

No checkout required, works on fork PRs — contents come from the API pinned to the PR's SHAs.

- **Diffs**: `githubControlCenter.openFileDiff` builds two `ghcc-pr:` URIs (`review/prUri.ts`, pure codec: path + query `prId/repo/number/sha/headOid/side[/empty]`) and runs `vscode.diff`. `review/PrContentProvider.ts` (TextDocumentContentProvider) serves blob content via REST `contents` (raw media type), cached per URI with a 1MB ceiling; `empty=1` marks the synthetic side of ADDED/DELETED files. Patches (hunks + `previous_filename` for renames) come from REST `GET /pulls/{n}/files` — GraphQL has no per-file patch — cached in `AsyncOidCache` and fetched BEFORE building URIs (renames need the old LEFT path).
- **Comments**: one global `CommentController` (`review/ReviewController.ts`). File-level comments have NO default VSCode entry point (`enableFileComments` only enables the capability): `githubControlCenter.review.addFileComment` (editor/title button on `ghcc-pr:` documents) runs `workbench.action.addComment` with `{fileComment: true}`. `commentingRangeProvider` gates gutters to hunk lines computed by `review/diffPatch.ts` (pure parser: `parseHunks`, `commentableRanges` per side) — out-of-diff comments are impossible by construction; the patch key travels in the URI (`headOid`), so ranges survive a window reload with an empty registry. Line coordinates: `review/reviewThreads.ts` (pure) maps GitHub 1-based ↔ editor 0-based (`toThreadAnchor`/`toThreadPosition`).
- **Pending review flow**: `addReviewThread` with `pullRequestId` auto-creates/attaches to the viewer's pending review (one per user per PR, GitHub rule); "Add Single Comment" = thread + immediate `submitPullRequestReview(COMMENT)`, refused with a warning when a pending review exists (never silently submit the batch). Submit = QuickPick (Comment/Approve/Request changes — the latter requires a body) → `submitPendingReview`; Discard = modal → `deletePullRequestReview`. Pending state is discovered on first diff open (fetched with `reviewThreads` + `reviews(states:[PENDING])`), surfaced via the `githubControlCenter.hasPendingReview` context key and a status-bar item.
- **Existing threads** render as native CommentThreads at their anchored line/side (LEFT threads on renamed files resolve the old path via the patch cache), with reply, resolve/unresolve (`commentThread == canResolve/canUnresolve` context values), "Pending"/"Resolved"/"Outdated" labels; outdated threads with `line: null` are skipped (v1). After every review mutation the controller reloads the snapshot and syncs threads **in place** via `review/threadSync.ts` (pure diff by thread id) — never dispose-all, or an in-progress reply box elsewhere would lose its text.
- **Viewed state**: tree checkboxes → `markFileAsViewed`/`unmarkFileAsViewed`, optimistic update on the cached file object with revert + tree refresh on error.

### 11. AI brief — `brief/ai.ts` CLI wrapper + `brief/briefPrompt.ts` pure prompt builder

- **What it is**: the details panel's "✨ Brief me" button generates a reviewer-oriented summary by spawning the Claude Code CLI headless (`claude -p`) — zero runtime deps (`node:child_process`), no API key, the user's own subscription.
- **Spawn lockdown**:
  - `--tools ""` (PR content is untrusted — it must never execute anything); `--setting-sources ""` + `--system-prompt-file` + `cwd: os.tmpdir()` (verified empirically: without them the user's CLAUDE.md personas/hooks/memory leak into the output); prompt via stdin (never argv); `shell: true` on win32 only (npm `.cmd` shim; nothing untrusted enters the command line).
  - The system prompt travels as a temp file because win32's shell path cannot carry newlines in argv — written into a per-run `mkdtemp` directory (removed on settle): concurrent windows cannot swap each other's prompt and a predictable /tmp name cannot be planted by another local user.
  - The generation timeout kills the whole process tree on win32 (`taskkill /T`; `child.kill()` would only hit the cmd.exe wrapper); stdin carries a no-op error handler (a fast-exiting child EPIPEs the prompt write; the close handler owns the outcome).
- **Settings & trust**: every `githubControlCenter.ai.*` key is **machine-scoped** so an untrusted workspace cannot point the extension at an arbitrary binary, inject the response `language` into the trusted system prompt, or push an out-of-enum `model` onto the (win32) command line — `model` is additionally validated against its enum at read time.
  - `ai.backend` (enum, only `claude-code` today) selects the backend and gates `refreshAiAvailability` — an unknown value disables AI instead of falling through to the claude path.
  - `ai.language` is deliberately backend-agnostic while `ai.claude.*` keys are backend-specific (a future `vscode.lm` backend — #19 — gets its own subtree and enum entry, no breaking change). VSCode has no conditional settings visibility, so the claude keys stay visible with a "Claude Code backend only" note.
- **Output format** (machine-parseable by contract): the system prompt allows only `## ` title lines and `- ` bullets, and `renderBriefText` styles those plus the things models emit anyway — any heading depth (`#`..`######`), `*`/`+` bullets, `1.` numbered lists (→ `<ol>`), paired backticks (→ `<code>`), and `**bold**` (→ `<strong>`), all content escaped first. Underscore/single-`*` italics are deliberately left literal (they collide with `snake_case` identifiers). Everything else renders as escaped paragraphs; never fight the model in the prompt when the renderer can absorb the drift. Model output renders **HTML-escaped** (never the raw-`bodyHtml` path).
- **Prompt input**: title/body (labelled untrusted, the description capped), file list (capped at 300 by churn), patches under a 60KB budget (largest churn first, the top file truncated at a hunk boundary rather than dropped when it alone exceeds the budget) — all from the existing `AsyncOidCache`s, no new API calls.
- **State** (`brief/briefState.ts` `BriefStore`, pure, no vscode imports — testable like `NewPrTracker`): one entry per PR; `done`/`error` pinned to the head oid they were produced on (a push resets both to idle — stale errors never blame new commits); `pending` blocks the whole PR regardless of oid (one CLI run per PR, even across a mid-generation push).
  - Summaries persist in `globalState` (FIFO cap 20, hydrated on activation — a window reload keeps the briefs; never passed to `setKeysForSync`, PR content must not leave the machine).
  - **No regenerate by design**: once a brief exists for the current head the button is disabled (tooltip says new commits re-enable it) — errors keep it enabled for retries.
- **Load-bearing companions** (all live inside `DetailsSession`, not `extension.ts`):
  - `refresh()` feeds every poll snapshot to `session.onPollSnapshot(allPrs)`, which re-points the session's open PR at the fresh raw-snapshot entry by id, otherwise `headRefOid` would freeze at click time and a push with the panel open would keep serving the stale cache key / disabled button. `extension.ts` still calls `refreshOpenDetails()` itself afterward, unconditionally — the panel's own fetch is independent of whether the poll's own fetch succeeded.
  - `currentDetails` is stored paired with its `prId` and `handleBriefRequest` refuses a mismatch, so a brief click racing a PR switch can never mix one PR's description with another's patches.
  - `detectAi` runs **lazily on the first PR-panel open** (a window that never opens one spawns no `claude --version`), with a timeout so a wedged CLI cannot leave availability undetermined; its results land behind a sequence counter (same pattern as `detailsRequestSequence`) so a slow stale probe never overwrites a newer config's availability.
  - Completion re-renders only under the shared `canSilentlyUpdatePanel()` guards (panel visible, composer empty, no mutation in flight, no confirmation modal open) — a brief finished after switching PR waits in the cache, and the silent-refresh skip compares the rendered brief state alongside the details JSON, so a brief that completed while the composer held text renders on the next poll instead of stranding as "Summarizing…".
  - An ai.*-only config change skips the GitHub poll; only an `ai.backend`/`ai.claude.command` change re-probes availability (language/model cannot affect it), via `session.refreshAiAvailabilityIfStarted()` — a no-op until the first panel open has started detection. AI UI hides entirely when `detectAi` fails.

### 12. Claude review — `claudeReview/`

- **What it is**: "Review with Claude" (two panel buttons sending the same message — next to "Brief me" in the header and next to "Checkout branch" in the merge box — both gated like "Brief me" through `isAiAvailable`, plus a PR-row context-menu entry that is always visible) opens a VSCode terminal in the local clone of the PR's repository and types `claude --worktree "#<n>" "/code-review <n>"`. Claude Code does all the git work: it fetches `pull/<n>/head` from `origin` into `<clone>/.claude/worktrees/pr-<n>` and prompts keep/remove on exit. The opposite trust posture from the brief (interactive, tools on) — which is why cross-fork PRs are refused (`IPullRequest.isCrossRepository`, fetched in the poll's `PR_FIELDS`): the PR's own `.claude/` settings load inside an already-trusted clone, where Claude Code's trust prompt most likely never appears (not verified).
- **Launch** (`claudeReview/claudeReview.ts`, pure, deps injected): `startClaudeReview` checks cross-fork → `ai.backend` → `detectAi` (run on every click: the row menu has no cached availability) → clone → terminal. `buildReviewCommandLine` is the only place the command line is built: double quotes only (arguments valid in bash, zsh, fish, PowerShell, cmd — the gaps: a binary path with spaces or shell punctuation is quoted, which PowerShell rejects as a command, and a backslash path is therefore left bare, which Git Bash mangles; documented in the README). The line is typed with `terminal.sendText` into the user's default shell, deliberately NOT `shellPath`: a terminal process cannot start the npm `.cmd` shim on Windows and would take its startup errors with it on exit. One new terminal per click — the extension cannot know whether Claude is still running in an old one, and typing into a live session would send the command as a chat message.
- **Reviewer note**: on PRs the viewer did not author (`IPullRequest.viewerDidAuthor`) the line carries `--append-system-prompt` with a fixed "you are a reviewer, do not modify, commit or push code" text — the ban covers the code only, never the review interactions (comment, approve, request changes), which the comment draft note allows on request. It must stay a CLI flag: `/code-review` reads the rest of its own line as the review target.
- **Verification note**: every launch (own PRs included) carries a fixed `VERIFICATION_NOTE` in the same `--append-system-prompt` value, after the reviewer note when there is one: the review's findings are candidates, one fresh read-only subagent tries to refute each against the actual code, and the report gives a verdict per finding (confirmed / downgraded / refuted, refuted ones kept). The text is typed inside double quotes into five shells — no `"`, `$`, backtick, backslash, `!` or `%` (asserted in the spec). The notes are kept short on purpose: a macOS terminal still in canonical mode (the shell has not started its line editor) drops a typed line of 1024 bytes or more, so the spec asserts the reviewer line stays under that with a 200-character binary path and a five-digit PR number. The builder itself does not check the length — a longer path is on the user; lengthening a note means re-running that arithmetic. Whether Claude follows it is verifiable only by hand on a real PR.
- **Thread note**: every launch also carries a fixed `THREAD_NOTE` right after the verification note: Claude reads the PR's existing review threads first and skips any finding a thread already covers, resolved ones included — a resolved point is never raised again. Adding it left about five bytes under the 1024 limit, paid for by trimming the other notes: the next addition has to cut text elsewhere.
- **Comment drafts**: on PRs the viewer did not author, a fixed `COMMENT_DRAFT_NOTE` follows the thread note: a friendly, constructive, brief comment draft per confirmed or downgraded finding, in the PR's language. Nothing is posted on Claude's own initiative, by decision: never add `/code-review --comment` or any automatic posting — a wrong comment to a colleague cannot be taken back. The note does let Claude comment, approve or request changes when the user asks for it in the session: a blanket "never post to GitHub" made it refuse those explicit requests. The language is left to Claude on purpose: a setting value in the typed line would reopen the shell-quoting problem.
- **Clone resolution** (`claudeReview/localClone.ts`, pure): workspace repositories (skipped when the workspace is untrusted) → remembered path (`globalState`, key `githubControlCenter.localClones`) → one-level scan of `githubControlCenter.localRepos.roots` (machine-scoped) → folder picker. A clone matches only when its **`origin`** is the PR's `owner/repo` (`matchesRepo`: exact owner/name; an http(s) origin must name `github.com`, SSH forms keep any host on purpose for host aliases, local paths and other schemes never match — a same-named mirror would serve a different `pull/<n>/head`) — not "any remote" like `checkoutBranch`, because Claude fetches from `origin` only. Every hit is normalised to the main checkout. A remembered path is dropped only when its origin was read and differs; a failed read keeps it.
- **IO** (`claudeReview/localCloneFs.ts`): `inspectRepo` runs `git rev-parse --git-common-dir --show-toplevel` (main checkout = parent of a common dir named `.git`, else the top level — submodules and `--separate-git-dir`; bare repositories resolve to "not a clone") + `git remote get-url origin` through `execFile` (never a shell — paths come from settings and pickers), with the git binary path from the `vscode.git` API. Its spec builds a real temporary repository with a linked worktree.
- The webview posts only `{ command: "claudeReview" }`; `DetailsSession` re-enables the panel in a `finally` because the folder picker can stay open indefinitely — skipped while a mutation or confirmation modal holds the freeze (a silent re-render can thaw the buttons mid-launch), and a launch-in-flight flag drops a second click.

### 13. Claude review overview — `reviewSessions/`

- **What it is**: the "Claude Reviews" editor tab (`githubControlCenter.openReviewOverview`, not gated on `isAiAvailable`) lists the review shells of this window and the Claude Code review sessions running on the machine, with status, status age and worktree path. Clicking a row shows its terminal.
- **Entry points**: a fourth sidebar view, `githubControlCenter.reviews` ("Claude Reviews"), exists only to hold the button — its tree is always empty, so its `viewsWelcome` entry (an "Open Claude Reviews" command link, no `when`) always shows; view-title icons are hidden until hover when several views are stacked, which is why the `$(checklist)` title icon on the three PR views was not enough. Its header description is `describeReviewShells` over the terminal names ("2 shells open"), updated on terminal open/close events only — no disk read, no polling, and never a badge (the badge invariant counts PRs). Plus the command palette.
- **Terminals first**: a row of the "In this window" group is a `vscode.window.terminals` entry whose name `parseReviewTerminalName` reads back (`claudeReview.ts`, the same codec `startClaudeReview` names it with — a renamed terminal is not a review terminal). Repo and PR number come from the name, so a shell stays listed as `no session` after Claude exits or when the launch failed. Sessions with no terminal here (another window, an external terminal, a hand-run `claude --worktree`) form the "Elsewhere on this machine" group: never focusable, labelled with the clone folder name and never with a PR title — nothing proves a hand-made `pr-<n>` worktree is that pull request.
- **Session state** comes from Claude Code's own registry, `~/.claude/sessions/<pid>.json` (`CLAUDE_CONFIG_DIR` honoured): `status` (`busy` / `idle` observed, shown raw — whether a session blocked on a permission prompt reports `busy` is NOT verified), `statusUpdatedAt`, `cwd`, `procStart`, `pidDomain`. **The format is internal to Claude Code and undocumented**: `parseSession` validates every field, a missing directory or a file of another shape is "not a session", and the page degrades to terminals without state. A review session is one whose `cwd` is `<clone>/.claude/worktrees/pr-<n>` or below it. No transcript (`~/.claude/projects`) and no session `name` is ever read: both carry PR-derived content.
- **Session → terminal** (`findOwningTerminal`, pure): one `ps -ax -o pid=,ppid=,lstart=` per refresh (`execFile`, `TZ=UTC`, 2s timeout), then a bounded ancestor walk (8 levels — shims and wrappers sit between the shell and claude) from the session pid to a terminal's `processId`. With a process table the answer is ancestry alone; the same-clone-same-PR fallback applies only without one (Windows has no `ps`, BusyBox rejects the columns). tmux is not matched. `isSameProcess` compares `lstart` with the file's `procStart`, so a stale file left by a crash cannot borrow the identity of a reused pid; a session of another `pidDomain` is skipped.
- **Controller** (`ReviewOverviewController.ts`, no vscode import, deps injected like `DetailsSession`): a 3s `setInterval` that runs only while the tab is visible, a refresh in flight is never stacked, rows are re-posted only when their serialised view changed, and a problem (unreadable files, no process table) is logged to the OutputChannel once per change of state — never a toast. `ReviewOverviewPanel.ts` is the webview wrapper; `ReviewOverviewHtml.ts` the static shell.
- **No re-render**: `webview.html` is set once per panel; rows arrive by `postMessage` and a dumb script rebuilds the list with `textContent` (scroll and focus survive). The script posts `ready` when it loads — a hidden webview is destroyed, so the controller re-posts on it. That script is the one part no spec covers (no DOM in the test setup).

## Behavioral invariants (do not break)

- **Toast anti-spam seeding**: the first successful fetch only seeds `NewPrTracker` without notifying — a window reload must never fire a toast storm. Toasts start from the second poll.
- **Silent poll failures**: fetch errors go to the "GitHub Control Center" OutputChannel and the last good data stays on screen. Never surface an error toast from the poll loop. The `PollScheduler` backoff is the same philosophy applied to cadence: repeated failures slow the polling down instead of surfacing anything to the user.
- **Badge count follows the `githubControlCenter.badge.*` settings and mirrors the views exactly** — `countToReview` (default on) adds the To Review view's contents (`toReview` + `needsAttention`), `countMine` (default off) the My PRs view, `countReviewed` (default off) the Reviewed view (fresh approvals only). Badge is set to `undefined` (not `{value: 0}`) when the configured count is 0.
- **Both trackers (`NewPrTracker`, `ReviewDecisionTracker`) run every poll even with `githubControlCenter.notifications.enabled` off** — only the toasts are gated. Skipping a tracker would replay the whole backlog as a toast storm when notifications are re-enabled.
- **Filters run before everything**: `applyFilters` (muted repos, hide drafts, hide reviewed) is applied to the snapshot before providers, badge, and trackers — lists, badge, and toasts must always agree. The badge counts the FILTERED lists.
- The displayed age is the PR's `createdAt` (age of the PR), not the review-request timestamp — fetching the real request time would require GitHub timeline events and was deliberately deferred.
- `statusCheckRollup` is `null` for repos without CI → mapped to `ciState: "NONE"`, never treated as an error.
- `activationEvents: ["onStartupFinished"]` is load-bearing: without it, badge and polling only start when the user opens the view.
- **Details-fetch errors are NOT silent** (unlike the poll loop): they are user-initiated, so `DetailsSession` renders them inside the panel. The poll loop's silence invariant is untouched.
- **Webview security**: CSP allows scripts only via a per-render nonce — `bodyHtml` values are the only raw-injected content and cannot execute. GitHub's mermaid sections (`section[data-type="mermaid"]` with the source in `data-json`) are rendered locally by the bundled mermaid (nonce'd script from `localResourceRoots`, `securityLevel: "strict"`); render failure falls back to the plain source, never a broken page. Webview messages may carry **user-typed text, the chosen merge method, and a composer-has-text boolean only** — never ids or URLs; the extension resolves the current PR itself and validates the merge method against the repo-allowed set.
- **Review overview messages carry an opaque row token only** (this is the overview's own rule; the rule above stays the PR details panel's, word for word): `ready`, or `focus` / `copyPath` with a token the extension minted per rendered row, runtime-validated and accepted only if it belongs to the current row list, with the terminal re-resolved among the open ones at click time — never a path, pid, session id, terminal key or command line. The page shows no content fetched from GitHub except the PR title already in the poll snapshot, written with `textContent`, under a nonce-only CSP for script and style.
- **Stale-response guard**: `DetailsSession.openPrDetails` uses a request sequence counter — only the latest click may render into the reused panel.
- **Claude review launches only through `buildReviewCommandLine`**: nothing but the configured binary, the numeric PR number and the fixed reviewer, verification, thread and comment draft notes reaches the terminal — never a title, branch name, repository name or any other string fetched from GitHub.
- **Stable VSCode APIs only** (Comments API, TextDocumentContentProvider, `vscode.diff`, tree checkboxes): no proposed APIs, ever — they break VSCodium/Cursor and marketplace installs. If a change seems to need one, redesign the change.
- **Review-mutation coordinates are hunk-derived**: the (side, line) sent to GitHub always comes from ranges computed off the REST patch for the pinned SHA — never from arbitrary editor positions. GitHub rejects out-of-diff lines ("line must be part of the diff"); a push between diff-open and comment surfaces that error as a toast and the next poll refreshes the oids.

## Conventions

- Interfaces are `I`-prefixed (`IPullRequest`); no `any`; named function declarations.
- Everything is in English, UI strings included.
- **PR descriptions: ALWAYS use the project-local `generate-pr-summary` skill (`.claude/skills/generate-pr-summary/`)** — never a global or plugin-provided PR-summary skill: external variants inject issue-tracker and multi-repo process that does not exist in this repository.
- This repository is personal and public: never reference employers, internal company tooling, or internal ticket systems in code, docs, commits, or PRs.
- **Plan stress-testing: ALWAYS use the project-local `redteam` skill (`.claude/skills/redteam/`)** — never a global or plugin-provided red-team skill. Reviews land in `docs/reviews/` (inline-only when in plan mode).
- `packageManager` field in package.json exists but corepack is not used — `.yarnrc.yml` `yarnPath` drives the Yarn version.
