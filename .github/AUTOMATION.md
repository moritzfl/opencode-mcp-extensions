# CI and agentic tooling

Maintainer reference. Using the plugin needs none of this; see the [README](../README.md).

## Workflows

| Workflow                                                     | Purpose                                                                        |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| [CI](workflows/ci.yml)                                       | Build, checks and tests                                                        |
| [MCP upstream drift](workflows/drift.yml)                    | Daily upstream checks; opens or updates drift PRs                              |
| [Branch maintenance](workflows/drift-branch-maintenance.yml) | Handles rebase conflicts and outdated drift branches                           |
| [PR classification](workflows/drift-pr-classification.yml)   | Labels a drift PR as reference-only or implementation included                 |
| [Drift agent](workflows/drift-agent.yml)                     | Starts an [audit](workflows/drift-audit.md) or a [fix](workflows/drift-fix.md) |
| [Copilot result](workflows/copilot-drift-result.yml)         | Publishes Copilot cloud agent results                                          |
| [Copilot setup](workflows/copilot-setup-steps.yml)           | Prepares the Copilot agent environment                                         |

## Upstream drift checks

[MCP upstream drift](workflows/drift.yml) runs daily at **05:17 UTC** on GitHub Actions and accepts a manual **Run
workflow**. Each check reports independently:

| Local command            | What triggers review                                                                                                                                                                                                                                                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run drift:spec`     | A new or promoted Beta/Stable extension in the [official MCP catalog](https://modelcontextprotocol.io/extensions/overview), a changed method or published extension specification, or a new or revised dated core protocol. Draft and Experimental publications are excluded.                                                               |
| `bun run drift:opencode` | Changes to the latest stable V2 tag **or** the development branch: MCP-related experimental flags, negotiation and transport code, extension identifiers, wire methods and SDK dependencies, plus the Desktop plugin contract, Psychoscript host/runtime, and Desktop toolchain. Source changes are leads for review, not proof of support. |
| `bun run drift:probe`    | A plugin-free copy of the newest V2 release behaves differently. It checks extension negotiation, Skills registration, App resource reads and card requests with default and experimental flags. It also checks whether native OAuth performs a headless client-credentials grant.                                                          |

The source checks resolve live Git refs on every run. They exit `0` for no relevant changes, `1` for drift (with changed
items and upstream comparison links), and `2` if the check could not complete. They cache Git objects locally;
`DRIFT_CACHE_DIR` overrides the cache directory. The runtime probe installs the exact tagged CLI temporarily through
npm, or accepts `TEST_OPENCODE` pointing at that release.

For `drift:spec` and `drift:opencode`, the scheduled workflow distinguishes aligned (`0`), drift (`1`), and error (`2`).
On drift it writes only `drift/spec.json` or `drift/opencode.json`, reruns the check, and publishes only when the rerun
is aligned and that reference file has a diff. Setup and parse errors still fail. The fixed branches `drift/mcp-spec`
and `drift/opencode-source` each have at most one open review PR. Only the reference changes in the publisher's commit.
The [fix agent](workflows/drift-fix.md) can add implementation changes in later commits.

[Branch maintenance](workflows/drift-branch-maintenance.yml) runs on pushes to `main`, daily, and on manual dispatch.
Like Renovate, it leaves a branch behind `main` alone unless it no longer rebases cleanly. It only tries the rebase and
never pushes it; a conflict launches a separate same-branch coding task whose prompt is limited to resolving that
rebase, running format/typecheck/tests, and pushing without merge. The daily publisher run fast-forwards or rebases its
branch onto `origin/main`, preserving human/Copilot commits, and adds at most one new drift automation commit, verified
to contain exactly the reference file. Rebased branches use a guarded `--force-with-lease=refs/heads/<branch>:<old-sha>`
push; all other updates use a regular fast-forward push. The full branch diff still drives classification, so preserved
non-reference work is labeled **Implementation/non-reference changes: Yes**. Only an original reference-only PR is
automatically closed and its branch deleted when main is already aligned with current upstream. Any implementation,
test, tooling, or other file keeps the PR open for review.

After PR creation or a reference update, PAT-authored branch activity from `COPILOT_BOT_TOKEN` relies on its normal CI
events and skips duplicate manual dispatch. With only `GITHUB_TOKEN`, the workflow makes one best-effort
`gh workflow run ci.yml --ref <branch>` dispatch using `actions: write`; failure emits a visible warning because GitHub
can suppress bot-authored events. Later reviewer pushes trigger normal PR workflows. The initial body is already
classified.

### Drift automation

[![Agentic drift review: GitHub Actions opens a draft, audits the latest commit and sends permitted fixes through a fresh audit before maintainer review.](drift-automation.svg)](drift-automation.svg)

A maintainer review is requested when a drift PR is ready to merge, or when the agents cannot resolve it. Nothing merges
by itself.

1. A drift PR is a draft until an audit passes. [Drift agent](workflows/drift-agent.yml) starts an audit for every new
   head, so it also covers rebases, manual pushes and audit runs that died.
2. The [audit](workflows/drift-audit.md) runs the checks and gives the agent read-only upstream evidence. A separate job
   validates the findings against that evidence, updates one PR comment and sets the `drift-audit` commit status.
3. A clean audit marks the PR ready and requests a maintainer review. With blockers, a
   [fix agent](workflows/drift-fix.md) commits to the same branch, limited to `src/`, `test/`, `docs/` and `README.md`,
   and the result is audited again. After two rounds, or when the fix agent changes nothing, the PR goes to the
   maintainer.

Both agents are [GitHub Agentic Workflows](https://github.github.com/gh-aw/) using the `codex` engine against the
OpenCode Go Inference API (`https://opencode.ai/inference/go/openai/v1`) with model `muse-ember-1.1` at max reasoning
effort. Recompile with `gh aw compile`. The Codex model catalogue for OpenCode Go models lives in
`.github/codex-models.json`; add an entry there before switching models. They need the `OPENCODE_API_KEY` secret: an
OpenCode Go API key created in the OpenCode Console with the **Models only** permission, in addition to the bot token
from the setup below. Running the audit by hand with its `replay` input checks a past `<base>..<head>` range of this
repository without publishing.

Set the repository variable `DRIFT_AGENT` to `copilot` to go back to Copilot cloud agent audits, described below.
Copilot resolves rebase conflicts in both modes.

Bot commits use Conventional Commits. The fix agent's temporary checkout runs a `prepare-commit-msg` hook before
publication. It preserves subjects such as `fix(events): handle empty titles` and adds `fix(drift):` to plain subjects.
Copilot re-authoring applies the same rule, using `docs(drift):` for findings-only commits.

### Copilot cloud agent mode

The PR description answers why Copilot does or does not recommend merging, one reason per upstream change. Copilot
checks its note with `check-findings` before committing.

While Copilot is working on a drift branch, publication and maintenance leave it alone until their next run.

An audit that finishes without committing findings is requested again by the next drift or maintenance run.

Like Renovate, automation rebuilds an outdated branch instead of rebasing it: if the branch changes only the drift
reference and `main`'s reference has moved since, it becomes `main` plus the current reference, in the same PR, followed
by a new audit. A branch with any other change is kept, and Copilot resolves conflicts.

A Copilot session commits in the name of the account that started it. Once the session has finished, the result workflow
re-authors those commits as the bot account and keeps Copilot as co-author. The automation's own commits use the bot
account too. Re-authored commits lose GitHub's Verified badge.

GitHub holds workflows for approval after Copilot pushes. The result workflow then starts CI itself and rebuilds "What
this PR changes", but only when the branch itself changed nothing in `.github/`; otherwise it asks for approval. Bot
pushes run workflows without approval, so publication and maintenance never push a branch that changes `.github/`.

Until there are findings, the description warns that nothing has been reviewed yet and says where the review will
appear. Each PR description reads top-down for a reviewer: a short status, Copilot's findings, what changed upstream,
what the PR changes (from its commit messages and files), then collapsed evidence. The
[classification workflow](workflows/drift-pr-classification.yml) recalculates the status line and change section when a
same-repo `drift/*` PR is opened, synchronized, reopened, or marked ready for review. **Reference-only** means no file
except the exact drift reference changed; anything else, including tests or tooling, is **Implementation included**.

Copilot's run log does not contain its conclusions, so the task asks Copilot to commit them to an `audit` array in the
drift reference file: `Recommendation: merge` or `Recommendation: do not merge yet`, then a few plain sentences. The
automation keeps that array until the tracked upstream sources move and does not request another audit while it exists;
delete it to ask for a new one. The status recommends merging only when Copilot recorded that advice and the checks
passed. Without findings it says so instead of treating a finished job as approval.

An automatic coding-agent task using GitHub Auto model selection is requested whenever drift publication confirms a PR
without findings and the existing main Agent Tasks PAT is configured. The scheduled workflow uses
`POST /agents/repos/{owner}/{repo}/tasks` with a user-to-server PAT and static instructions to treat the current PR and
upstream compare links as untrusted data, decide whether a reference-only merge is sufficient, and, if needed, edit that
exact same branch, add or update tests, run relevant tests, and not merge. The agent records findings as described
above; it must not attempt to post a PR comment. The [result workflow](workflows/copilot-drift-result.yml) uses
`GITHUB_TOKEN` to refresh the status line and keep one `github-actions[bot]`-attributed `[Automated Copilot audit]`
comment that only points to the description. Reports and comments must not expose tokens, credentials, or sensitive log
data. The payload names the repository, PR number, and exact head branch, but does not embed the PR body or report. The
schedule and manual dispatches backfill open drift PRs. A push to `main` never requests an audit; it only asks Copilot
to resolve a rebase conflict, such as one caused by a new drift baseline on `main`. A hidden `copilot-task-requested:`
head-SHA marker prevents duplicate requests and is written only after a successful task response while preserving the
rest of the body. Old assignment markers do not suppress tasks. Body-only edits and the classification workflow do not
request tasks; later automated reference updates may request a task for the new head SHA. A missing Agent token produces
an Actions notice without stopping deterministic PR automation. Unexpected configured-token Agent Tasks API failures
fail visibly. Direct Agent Tasks remain Copilot bot-authored. Only 403/422 use a clearly labeled automated-CI `@copilot`
comment fallback, authored by the preferred publication-token owner. Maintenance close comments are also prefixed with
`[Automated drift CI]`.

### One-time Copilot setup

Create the machine-user account `moritzfl-bot`, add it as a repository collaborator with **Write**, and create a classic
PAT because fine-grained PATs cannot currently access a personal-user repository merely as an outside collaborator.
Grant only `repo` and `workflow`, set a short expiration, and use it only for these repositories. No Agent Tasks
permission is needed on this publication token unless direct tasks are explicitly desired. Store it as the repository
Actions secret `COPILOT_BOT_TOKEN`; never print or commit it. The bot account's Write access and the secret's short
lifetime limit the broad classic-token scope.

Keep a separate user-to-server PAT owned by `moritzfl` as the existing main Actions secret with **Agent tasks:
read/write**. This main PAT retains direct Agent Tasks access and is used exclusively for direct `/agents` calls. It
never receives publication writes. Publication and maintenance prefer `COPILOT_BOT_TOKEN`, then `GITHUB_TOKEN`; branch
pushes, PR publication/body edits, comments, closes, and maintenance therefore appear as `moritzfl-bot` when the bot
token is configured and as `github-actions[bot]` otherwise. This avoids human-looking comments when the bot token is
absent. Direct Agent Tasks never fall back to the bot or to `GITHUB_TOKEN`; when they succeed, Copilot work appears as
the Copilot agent rather than as a human-authored `@copilot` request.

GitHub Agent Tasks is a public preview available to Copilot Pro, Pro+, and Max, subject to repository policy and model
availability. `head_ref` plus `base_ref` targets coding execution on the existing PR branch; this is distinct from the
Issues assignee API, which can request review/assignment without guaranteeing a coding-agent session or edit. A live run
is still required to verify account, repository-policy, and endpoint availability. If that endpoint returns 403 or 422,
automation posts an `@copilot` comment prefixed `[Automated drift CI fallback — GitHub Agent Tasks API unavailable]`.
GitHub attributes any comment made with a PAT to the token owner, even when the text identifies CI as the originator;
server-to-server `GITHUB_TOKEN` cannot start Agent Tasks. The 403/422 fallback uses `COPILOT_BOT_TOKEN` first and falls
back to `GITHUB_TOKEN` when the bot secret is absent, so its label is always shown and configured runs avoid
human-looking comments. The rebase-conflict fallback follows the same order. Direct `/agents` calls continue to use only
the existing main PAT. GitHub Auto still selects the model; other API failures fail visibly.

`drift:probe` remains an explicit failing/reporting runtime alert. It has no safe reference baseline: the workflow does
not invent one, edit test expectations, or open a drift PR for it. Review runtime behavior and update
[`test/opencode.test.ts`](../test/opencode.test.ts) only after verifying the new behavior. For a manual source review,
run `bun run drift:spec --write-baseline` or `bun run drift:opencode --write-baseline` and inspect the diff in
[`drift/`](../drift/).
