# github-actions

Shared composite GitHub Actions used across eledg projects.

## Actions

### `setup-pnpm`

Installs Node.js (LTS by default) and pnpm, optionally restores the pnpm store and Turborepo caches, and installs dependencies.

```yaml
- uses: eledg/github-actions/setup-pnpm@v1
  with:
    enable-turbo-cache: "true" # enable for jobs that run turbo tasks
```

| Input                | Required | Default | Description                                                                                                                                  |
| -------------------- | -------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `cache-store`        | No       | `false` | Restore and save the pnpm store with `actions/cache`. Set to `'true'` only if measuring shows it beats installing without it.               |
| `enable-turbo-cache` | No       | `false` | Cache the `.turbo` directory between runs. Set to `'true'` for jobs that run turbo tasks.                                                    |
| `filter`             | No       | `''`    | pnpm workspace filter for the install (e.g. a package, or `<package>...` with its dependencies). Empty installs everything; no match fails. |
| `node-version`       | No       | `lts/*` | Node.js version to install                                                                                                                   |

The store cache is off by default. pnpm's [CI guide](https://pnpm.io/continuous-integration) says caching the store isn't guaranteed to make installs faster. On GitHub's runners a cold `pnpm install` was only 3–5 s slower than one from a restored store, but restoring took longer than that in every repo measured. It took 2–18 s for stores under 500 MB, ~50 s for 1 GB and ~60–100 s for 2.2 GB, mostly spent unpacking.

---

### `deploy-vercel`

Deploys a Vercel project to preview or production.

```yaml
- uses: eledg/github-actions/deploy-vercel@v1
  with:
    production: true
    vercel-org-id: ${{ secrets.VERCEL_ORG_ID }}
    vercel-project-id: ${{ secrets.VERCEL_PROJECT_ID }}
    vercel-token: ${{ secrets.VERCEL_TOKEN }}
```

| Input               | Required | Default | Description                                                              |
| ------------------- | -------- | ------- | ------------------------------------------------------------------------ |
| `production`        | No       | `false` | Deploy to production (`--prod`)                                          |
| `vercel-org-id`     | Yes      | —       | Vercel organisation ID                                                   |
| `vercel-project-id` | Yes      | —       | Vercel project ID                                                        |
| `vercel-token`      | Yes      | —       | Vercel auth token                                                        |
| `build-env`         | No       | —       | Build-time env vars for the Vercel build, one `KEY=value` per line (`--build-env`) |

---

### `check-coverage`

Runs `pnpm coverage` and uploads results to Codecov.

```yaml
- uses: eledg/github-actions/check-coverage@v1
  with:
    codecov-token: ${{ secrets.CODECOV_TOKEN }}
```

| Input           | Required | Description          |
| --------------- | -------- | -------------------- |
| `codecov-token` | Yes      | Codecov upload token |

---

### `report-coverage`

Adds lcov reports together, works out coverage on the lines a pull request changed the way [SonarQube does](https://docs.sonarsource.com/sonarqube-cloud/managing-your-projects/metric-definitions) (covered lines and branches, over all lines and branches), and fails below a threshold. The gaps go in one PR comment, the job summary, and annotations in the PR's **Files changed**. It calls no outside service.

```yaml
coverage:
  if: github.event_name == 'pull_request'
  permissions:
    contents: read
    pull-requests: write # the comment
    checks: write # the annotations
  steps:
    - uses: actions/checkout@v7
      with:
        fetch-depth: 2
    # …run the tests here, or download the reports from the jobs that did
    - uses: eledg/github-actions/report-coverage@v1
      with:
        reports: |
          packages/*/coverage/lcov.info
          packages/*/coverage-integration/lcov.info
        sources: packages/**/*.{ts,tsx}
        exclude: |
          **/*.test.ts
          # Generated
          packages/*/src/generated/**
```

| Input            | Required | Default                 | Description                                                                                                         |
| ---------------- | -------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `reports`        | Yes      | —                       | Globs for the lcov files, one per line. Each must match at least one                                                |
| `sources`        | No       | every JS and TS file    | Globs for the source files to measure, one per line                                                                 |
| `exclude`        | No       | `''`                    | Globs for source files not to measure, one per line                                                                 |
| `threshold`      | No       | `80`                    | The lowest coverage on new code that passes, in percent                                                             |
| `min-lines`      | No       | `20`                    | A PR with fewer new lines to cover isn't held to the threshold. `0` holds every PR to it                            |
| `comment`        | No       | `true`                  | Comment on the PR. Never on a PR from a fork                                                                        |
| `annotate`       | No       | `true`                  | Mark uncovered lines in the changed files, through a neutral check run. Needs `checks: write`                       |
| `check-name`     | No       | `Uncovered lines`       | Name of that check run                                                                                              |
| `skipped-reason` | No       | `''`                    | Why there is nothing to measure (e.g. the tests failed). When set, it only updates the comment to say so, and passes |
| `github-token`   | No       | `${{ github.token }}`   | Token for the comment and annotations                                                                               |

| Output              | Description                                                          |
| ------------------- | -------------------------------------------------------------------- |
| `new-code-coverage` | Coverage on new code, in percent. Empty with no new lines to cover   |
| `overall-coverage`  | Coverage of every measured file, in percent                          |
| `comment-id`        | ID of the created or updated PR comment                              |

- Paths in the reports must be relative to the repo root. With Vitest, that is the lcov reporter's `projectRoot` option.
- Have the test runner report source files that no test loads (Vitest's `coverage.include`). A changed file that is in no report fails the check, because nothing says whether it's tested.
- Check out the PR's merge commit, the default on `pull_request`, with `fetch-depth: 2`. That is the code the tests ran on. With any other `ref`, use `fetch-depth: 0`.

---

### `sonar-scan`

Runs a SonarCloud scan with a `sonar-scanner-cli` downloaded straight from `binaries.sonarsource.com` (bypassing the npm bootstrapper and its sonarcloud.io JRE-provisioning call), and can fail the job on a failed quality gate or on new issues. Run it from the repo root: the scan reads `sonar-project.properties` there, and the issue check takes the project key from it. Needs the coverage reports and `fetch-depth: 0` checkout the scan itself needs.

```yaml
- uses: eledg/github-actions/sonar-scan@v1
  with:
    sonar-token: ${{ secrets.SONAR_TOKEN }}
    wait-for-quality-gate: true
    fail-on-new-issues: true
```

| Input                   | Required | Default      | Description                                                                                                                                                       |
| ----------------------- | -------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sonar-token`           | Yes      | —            | SonarCloud token                                                                                                                                                  |
| `wait-for-quality-gate` | No       | `false`      | Wait for the quality gate result and fail the job if it fails                                                                                                     |
| `fail-on-new-issues`    | No       | `false`      | Fail on any unresolved issue on new code: the pull request's for `pull_request` runs, `main`'s otherwise. Runs even if the gate failed, so the count is reported. |
| `scanner-version`       | No       | `8.1.0.6389` | `sonar-scanner-cli` version (no-JRE build)                                                                                                                        |

---

### `filter-changes`

Outputs a boolean indicating whether any of the specified paths were modified in the current push or PR. Requires the repo to be checked out with `fetch-depth: 0`.

```yaml
- uses: actions/checkout@v7
  with:
    fetch-depth: 0
- id: set-result
  uses: eledg/github-actions/filter-changes@v1
  with:
    paths: apps/ui,packages/shared
```

| Input   | Required | Description                            |
| ------- | -------- | -------------------------------------- |
| `paths` | Yes      | Comma-separated list of paths to watch |

| Output   | Description                                             |
| -------- | ------------------------------------------------------- |
| `result` | `true` if any matching files changed, otherwise `false` |

---

### `cdk-synth`

Assumes an AWS IAM role via OIDC and runs `pnpm --filter <filter> synth -- -c <context-key>=<env-name>`. Any app-specific environment variables (e.g. secrets passed to the CDK app) should be set at the calling job level.

```yaml
- uses: eledg/github-actions/cdk-synth@v1
  with:
    role-to-assume: arn:aws:iam::123456789012:role/GitHubActionsOIDCRole-eu-west-1
    env-name: staging
    # filter: cdk        # override if your CDK workspace is not named 'infra'
    # context-key: env   # override if your CDK app uses a different context key
```

| Input            | Required | Default     | Description                                               |
| ---------------- | -------- | ----------- | --------------------------------------------------------- |
| `role-to-assume` | Yes      | —           | IAM role ARN to assume via OIDC                           |
| `env-name`       | Yes      | —           | CDK context value passed as `-c <context-key>=<env-name>` |
| `aws-region`     | No       | `eu-west-1` | AWS region                                                |
| `filter`         | No       | `infra`     | pnpm workspace filter for the CDK app                     |
| `context-key`    | No       | `envName`   | CDK context key passed via `-c KEY=value`                 |
| `app`            | No       | —           | CDK app command passed as `--app`; defaults to `cdk.json` |

Requires `id-token: write` permission on the calling job.

---

### `cdk-diff`

Assumes an AWS IAM role via OIDC and runs `pnpm --filter <filter> diff -- -c <context-key>=<env-name>`. On pull requests, posts the diff as a comment. Any app-specific environment variables should be set at the calling job level.

```yaml
- uses: eledg/github-actions/cdk-diff@v1
  with:
    role-to-assume: arn:aws:iam::123456789012:role/GitHubActionsOIDCRole-eu-west-1
    env-name: prod
    # filter: cdk        # override if your CDK workspace is not named 'infra'
    # context-key: env   # override if your CDK app uses a different context key
```

| Input            | Required | Default     | Description                                               |
| ---------------- | -------- | ----------- | --------------------------------------------------------- |
| `role-to-assume` | Yes¹     | —           | IAM role ARN to assume via OIDC                           |
| `env-name`       | Yes¹     | —           | CDK context value passed as `-c <context-key>=<env-name>` |
| `aws-region`     | No       | `eu-west-1` | AWS region                                                |
| `filter`         | No       | `infra`     | pnpm workspace filter for the CDK app                     |
| `context-key`    | No       | `envName`   | CDK context key passed via `-c KEY=value`                 |
| `app`            | No       | —           | CDK app command passed as `--app`; defaults to `cdk.json` |
| `label`          | No       | —           | PR comment heading; each label gets its own comment       |
| `skipped-reason` | No       | —           | Runs no diff, and says in the PR comment why              |

¹ Unless `skipped-reason` is set.

Requires `id-token: write` and `pull-requests: write` permissions on the calling job (only `pull-requests: write` with
`skipped-reason`).

When a job decides there is nothing to diff, pass `skipped-reason` instead of skipping the step. It runs no diff and
needs no AWS credentials or install, but still updates the PR's comment (the same one, per label) to say the diff was
skipped and why. So a diff posted for an earlier commit is never left standing once later commits drop the
infrastructure changes.

```yaml
- uses: eledg/github-actions/cdk-diff@v1
  with:
    skipped-reason: no change since `${{ github.event.pull_request.base.sha }}` reaches the CDK app
    label: staging
```

Without a `label`, the action keeps one comment per PR. With one, each label gets its own comment, headed and
footed with the label, so a PR can show the diff of several environments, each assumed with its own role. Run one
`cdk-diff` per environment, for example in separate jobs. When the CDK prints each stack's environment, the table
shows its account and region.

```yaml
- uses: eledg/github-actions/cdk-diff@v1
  with:
    role-to-assume: arn:aws:iam::111111111111:role/github-diff
    env-name: staging
    aws-region: eu-west-2
    label: staging
# A second CDK app in the same workspace, diffed against another account
- uses: eledg/github-actions/cdk-diff@v1
  with:
    role-to-assume: arn:aws:iam::222222222222:role/github-diff-legacy
    env-name: legacy
    app: pnpm exec tsx src/legacy.ts
    label: legacy
```

---

### `check-drizzle-migrations`

Checks a Drizzle Kit (0.x) migrations folder before merge, and reports every result in one PR comment and the job
summary. No database is needed. It fails the job when:

- **`drizzle-kit check` fails**: two migrations share a parent snapshot (two PRs each added the next migration), or a
  snapshot is malformed.
- **The schema has changes with no migration**: it runs `drizzle-kit generate` and fails if anything is written. The
  folder is put back afterwards. A rename question, which `generate` can't ask without a terminal, fails too.
- **The journal is out of order**: new entries must come after the base's, with `idx` counting up by one and a `when`
  later than every earlier entry's. Drizzle's Postgres migrator applies only entries with a `when` later than the last
  one it applied, so a migration generated before one already merged would be skipped without an error.
- **A migration already on the base changed**: its SQL, snapshot or journal entry was edited, deleted or renamed. The
  migrator never re-runs a migration it has applied, so the edit would never reach a database that has it.
- **A new migration can't run in a transaction**: the migrator runs every pending migration in one transaction, so
  `CREATE INDEX CONCURRENTLY`, `VACUUM` and the like fail the deploy.
- **[Squawk](https://squawkhq.com/docs/rules) reports a finding** in a new migration, linted as running in a
  transaction. Set `fail-on-lint: 'false'` to report findings as warnings instead.

Run it on pull requests and on pushes to the default branch. Two PRs can each pass alone and clash once both are
merged, and the push run catches that.

```yaml
check-db-migrations:
  runs-on: ubuntu-latest
  permissions:
    contents: read
    pull-requests: write
  steps:
    # The base commit must be in the history.
    - uses: actions/checkout@v7
      with:
        fetch-depth: 0
        filter: blob:none
    - uses: eledg/github-actions/setup-pnpm@v1
      with:
        filter: db
    - uses: eledg/github-actions/check-drizzle-migrations@v1
      with:
        pg-version: '17'
```

| Input             | Required | Default                                     | Description                                                              |
| ----------------- | -------- | ------------------------------------------- | ------------------------------------------------------------------------ |
| `db-package`      | No       | `db`                                        | pnpm workspace filter for the package with the Drizzle config            |
| `drizzle-config`  | No       | `drizzle.config.ts`                         | Drizzle Kit config, relative to that package                             |
| `schema-path`     | No       | `packages/db/src/schema/`                   | Schema folder, relative to the repo root                                 |
| `migrations-path` | No       | `packages/db/src/migrations/`               | Migrations folder (Drizzle Kit's `out`), relative to the repo root       |
| `base-sha`        | No       | The PR's base, or the commit before a push | The commit to compare with                                               |
| `pg-version`      | No       | —                                           | Postgres version, for Squawk                                             |
| `squawk-version`  | No       | `2.75.0`                                    | `squawk-cli` version from npm                                            |
| `squawk-config`   | No       | —                                           | Squawk config file; by default the nearest `.squawk.toml` above the migrations folder |
| `fail-on-lint`    | No       | `true`                                      | Fail on Squawk findings; `'false'` reports them as warnings              |
| `comment`         | No       | `true`                                      | Comment on the PR (never on a push, or on a PR from a fork)              |
| `comment-when-unchanged` | No | `true`                                      | Also comment when the schema and migrations didn't change; `'false'` only updates an earlier comment |
| `github-token`    | No       | `github.token`                              | Token for the PR comment                                                 |

Outputs: `has-changes` (whether the schema or migrations changed since the base) and `comment-id`.

Every PR gets the comment. When the schema and migrations didn't change and every check passed, it says so, and later
pushes update the same comment, so it never describes a migration that has since been removed. Set
`comment-when-unchanged: 'false'` to comment only on PRs that change them; an earlier comment is still updated.

**Squawk.** Its defaults include rules that every Drizzle migration breaks until the repo decides:

- `require-lock-timeout` and `require-statement-timeout`: start each migration with
  `SET LOCAL lock_timeout = '…';--> statement-breakpoint` (and the same for `statement_timeout`). It lasts until the
  migrator's transaction ends.
- Style rules such as `prefer-text-field` and `prefer-bigint-over-int`: exclude any the schema doesn't follow.

Put exclusions in a `.squawk.toml` at or above the migrations folder, each with its reason:

```toml
excluded_rules = [
  "prefer-text-field", # varchar(n) is our convention for bounded fields
]
```

For a single statement, put `-- squawk-ignore <rule>` and the reason on the line above it. Squawk suggests
`CONCURRENTLY` for an index on an existing table, which the migrator can't run. On a small table, ignore the rule and
say why. On a large one, create the index concurrently outside the migrator first, and write the migration as
`CREATE INDEX IF NOT EXISTS`.

---

### `check-action-dependencies`

Scans composite `action.yml` files for outdated action dependencies and opens a PR with major-version updates. Dependabot covers `.github/workflows/` files but not composite action files — this fills that gap.

Add a scheduled workflow to any repo that uses composite actions:

```yaml
name: Check Action Dependencies

on:
  schedule:
    - cron: "0 3 * * 5" # Every Friday at 3am UTC
  workflow_dispatch:

permissions:
  contents: write
  pull-requests: write

jobs:
  update-dependencies:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: eledg/github-actions/check-action-dependencies@v1
        with:
          github-token: ${{ secrets.GITHUB_TOKEN }}
```

| Input          | Required | Description                                                          |
| -------------- | -------- | -------------------------------------------------------------------- |
| `github-token` | Yes      | GitHub token — pass `secrets.GITHUB_TOKEN` from the calling workflow |

Requires `contents: write` and `pull-requests: write` permissions on the calling workflow. If updates are found, the action commits the changes to a `deps/action-updates` branch and opens a PR. If a PR from a previous run is still open, it force-pushes to that branch instead of opening a duplicate.

---

### `update-pnpm`

Checks for a newer pnpm version on npm and opens a PR to update the `packageManager` field in `package.json` and regenerate the lockfile. No-ops if already on the latest version.

```yaml
- uses: actions/checkout@v7
- uses: eledg/github-actions/update-pnpm@v1
  with:
    github-token: ${{ secrets.GITHUB_TOKEN }}
    reviewers: your-github-username
    assignees: your-github-username
```

To merge patch and minor upgrades automatically once required checks pass, pass a PAT and set `auto-merge-update-types`. Pair it with `min-release-age-days`, so a release has been public for a while before it can merge unattended:

```yaml
- uses: eledg/github-actions/update-pnpm@v1
  with:
    github-token: ${{ secrets.PAT_TOKEN }}
    auto-merge-update-types: patch,minor
    min-release-age-days: 5 # only offer releases public for 5+ days
```

| Input          | Required | Default | Description                                                    |
| -------------- | -------- | ------- | -------------------------------------------------------------- |
| `github-token` | Yes      | —       | GitHub token with `contents: write` and `pull-requests: write` |
| `reviewers`    | No       | `''`    | Comma or newline separated list of pull request reviewers      |
| `assignees`    | No       | `''`    | Comma or newline separated list of pull request assignees      |
| `labels`       | No       | `build` | Labels to apply to the pull request                            |
| `node-version` | No       | `lts/*` | Node.js version to install                                     |
| `auto-merge-update-types`         | No       | `''`    | Comma-separated bump types (`patch`, `minor`, `major`) whose PR gets auto-merge enabled. Empty leaves every PR for manual merge. See [`enable-auto-merge`](#enable-auto-merge) |
| `min-release-age-days`            | No       | `0`     | Only offer releases published at least this many days ago: the newest stable release that old is chosen (like Dependabot `cooldown` and pnpm `minimumReleaseAge`). `0` offers the latest |

Requires `contents: write` and `pull-requests: write` permissions on the calling workflow.

> **Note:** PRs created with `secrets.GITHUB_TOKEN` will not trigger `pull_request` workflows in the consuming repo — this is a GitHub limitation to prevent recursive runs. If you need the opened PR to run your CI, pass a PAT instead:
>
> ```yaml
> github-token: ${{ secrets.PAT_TOKEN }}
> ```
>
> The PAT needs `contents: write` and `pull-requests: write` scopes. When a PAT is used, GitHub treats the PR as user-initiated and `pull_request` fires normally.

---

### `review-major-upgrade`

Posts a comment asking Claude to review a major-version dependency bump: check compatibility with the repo (and its other dependencies), make safe fixes directly on the PR branch, and reply with a structured summary. Used internally by [`update-turbo`](#update-turbo) and [`update-pnpm`](#update-pnpm), and by the [Dependabot major version review](#dependabot-major-version-review) workflow below — it can also be called directly from any workflow that opens or reacts to a major-version-bump PR.

Requires the [Claude GitHub App](https://github.com/apps/claude) to be installed on the repository so that `@claude` mentions are picked up.

`dependabot/fetch-metadata`'s `previous-version`/`new-version` outputs come back **blank**, not just imprecise, whenever a PR groups more than one package together — even when the group's overall `update-type` is major. Pass `pr-body` in that case: Dependabot always renders a structured per-package version table into the PR body it generates, regardless of grouping, and it's included as optional additional context Claude can fall back on.

```yaml
- uses: eledg/github-actions/review-major-upgrade@v1
  with:
    github-token: ${{ secrets.GITHUB_TOKEN }}
    pr-number: ${{ steps.create-pr.outputs.pull-request-number }}
    dependency-name: some-package
    previous-version: "3.4.0"
    new-version: "4.0.0"
    # pr-body: ${{ github.event.pull_request.body }}  # fallback for grouped updates
    # release-notes-url: https://github.com/owner/some-package/releases/tag/v4.0.0
    # hints: |
    #   - Specific config file or API this dependency's major bumps tend to affect
```

| Input                | Required | Default | Description                                                                      |
| --------------------- | -------- | ------- | --------------------------------------------------------------------------------- |
| `github-token`        | Yes      | —       | GitHub token with `pull-requests: write`, used to post the comment                |
| `pr-number`           | Yes      | —       | Pull request number to comment on                                                 |
| `dependency-name`     | Yes      | —       | Name of the dependency being bumped (comma-separated for grouped updates)         |
| `previous-version`    | No       | `''`    | Current version, if known precisely. Often blank for grouped updates              |
| `new-version`         | No       | `''`    | New (major-bumped) version, if known precisely. Same caveat as `previous-version` |
| `pr-body`             | No       | `''`    | Full PR body. Optional fallback so Claude can source exact versions when the scalar inputs are blank or only cover one package in a group |
| `release-notes-url`   | No       | `''`    | Direct link to the changelog/release notes. If omitted, Claude looks them up itself |
| `hints`               | No       | `''`    | Freeform extra context appended to the prompt, one bullet point per line          |

Requires `pull-requests: write` permission on the calling workflow.

---

### `enable-auto-merge`

Turns on GitHub [auto-merge](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/incorporating-changes-from-a-pull-request/automatically-merging-a-pull-request) for a dependency-update PR when its semver update type is allowed, so it merges once the branch's required checks pass. When the type is not allowed (for example, a grouped Dependabot PR that has since picked up a major), it turns auto-merge off again. Used internally by [`update-pnpm`](#update-pnpm) and [`update-turbo`](#update-turbo), and by the [Dependabot auto-merge](#dependabot-auto-merge) workflow below.

Auto-merge waits for the base branch's required status checks, so it is only as safe as those checks. The repository must allow auto-merge (Settings → General → Allow auto-merge).

If the PR's checks have already passed (for example, when the workflow is re-run), `gh pr merge --auto` merges it straight away. When another PR merged into the base a moment earlier, that merge fails with "Base branch was modified", so the action retries up to three times, 10 and then 20 seconds apart, before failing.

Pass a PAT or GitHub App token, not `secrets.GITHUB_TOKEN`. GitHub does not start workflow runs for events made with `GITHUB_TOKEN`, so a merge it enabled would not run the base branch's `push` workflows (release, deploy).

```yaml
- uses: eledg/github-actions/enable-auto-merge@v1
  with:
    github-token: ${{ secrets.PAT_TOKEN }}
    pr-number: ${{ github.event.pull_request.number }}
    update-type: ${{ steps.metadata.outputs.update-type }}
```

| Input                  | Required | Default        | Description                                                                                          |
| ---------------------- | -------- | -------------- | ---------------------------------------------------------------------------------------------------- |
| `github-token`         | Yes      | —              | PAT or GitHub App token with `contents: write` and `pull-requests: write`                            |
| `pr-number`            | Yes      | —              | Pull request number                                                                                  |
| `update-type`          | Yes      | —              | `patch`, `minor` or `major`, or the `dependabot/fetch-metadata` form (`version-update:semver-patch`). Empty or unknown counts as not allowed |
| `allowed-update-types` | No       | `patch,minor`  | Comma-separated update types to auto-merge                                                           |
| `merge-method`         | No       | `squash`       | `squash`, `merge` or `rebase`                                                                        |
| `recreate-dependabot-on-conflict` | No | `false` | `true` to comment `@dependabot recreate` when the PR conflicts with its base (at most once per PR). Dependabot can open a grouped PR against a base that a sibling PR from the same run has since changed; `@dependabot rebase` reports such a PR as already up to date. Recreating overwrites commits others pushed to the PR |

| Output    | Description                                                    |
| --------- | -------------------------------------------------------------- |
| `enabled` | `true` if auto-merge is enabled on the PR afterwards, otherwise `false` |

---

### `update-turbo`

Checks for a newer turbo version on npm and opens a PR to update using `@turbo/codemod`, which migrates `turbo.json` and other config files automatically. No-ops if already on the latest version.

Requires dependencies to already be installed — run [`setup-pnpm`](#setup-pnpm) before this action. `@turbo/codemod` detects the current turbo version by shelling out to `pnpm turbo --version`; without `node_modules` already present, that triggers pnpm's auto-install-on-run behavior, which prints install progress noise to stdout that the codemod mistakes for the version string and crashes on.

```yaml
- uses: actions/checkout@v7
- uses: eledg/github-actions/setup-pnpm@v1
  with:
    enable-turbo-cache: "true"
- uses: eledg/github-actions/update-turbo@v1
  with:
    github-token: ${{ secrets.GITHUB_TOKEN }}
    reviewers: your-github-username
    assignees: your-github-username
```

To merge patch and minor upgrades automatically once required checks pass, pass a PAT and set `auto-merge-update-types`:

```yaml
- uses: eledg/github-actions/update-turbo@v1
  with:
    github-token: ${{ secrets.PAT_TOKEN }}
    auto-merge-update-types: patch,minor
```

| Input          | Required | Default | Description                                                    |
| -------------- | -------- | ------- | -------------------------------------------------------------- |
| `github-token` | Yes      | —       | GitHub token with `contents: write` and `pull-requests: write` |
| `reviewers`    | No       | `''`    | Comma or newline separated list of pull request reviewers      |
| `assignees`    | No       | `''`    | Comma or newline separated list of pull request assignees      |
| `labels`       | No       | `build` | Labels to apply to the pull request                            |
| `node-version` | No       | `lts/*` | Node.js version to install                                     |
| `auto-merge-update-types`         | No       | `''`    | Comma-separated bump types (`patch`, `minor`, `major`) whose PR gets auto-merge enabled. Empty leaves every PR for manual merge. See [`enable-auto-merge`](#enable-auto-merge) |
| `auto-merge-min-release-age-days` | No       | `5`     | Only enable auto-merge once the new version has been published this many days. A younger release still gets its PR; a later run enables auto-merge on it |

Requires `contents: write` and `pull-requests: write` permissions on the calling workflow.

> **Note:** PRs created with `secrets.GITHUB_TOKEN` will not trigger `pull_request` workflows in the consuming repo — this is a GitHub limitation to prevent recursive runs. If you need the opened PR to run your CI, pass a PAT instead:
>
> ```yaml
> github-token: ${{ secrets.PAT_TOKEN }}
> ```
>
> The PAT needs `contents: write` and `pull-requests: write` scopes. When a PAT is used, GitHub treats the PR as user-initiated and `pull_request` fires normally.

---

### `setup-playwright`

Installs Playwright Chromium for a pnpm workspace with caching. On a cache hit, only the system dependencies are installed (skipping the full browser download). Fails if the filter matches no workspace.

```yaml
- uses: eledg/github-actions/setup-playwright@v1
  # with:
  #   filter: app   # override if your Playwright workspace is not named 'web'
```

| Input    | Required | Default | Description                                                |
| -------- | -------- | ------- | ---------------------------------------------------------- |
| `filter` | No       | `web`   | pnpm workspace filter for the package that runs Playwright |

---

### Dependabot major version review

Add a workflow to any repo that uses Dependabot, so that a major-version-bump PR gets an `@claude` comment asking it to check compatibility and fix what it safely can. Uses [`review-major-upgrade`](#review-major-upgrade) under the hood.

It triggers on `pull_request`, as [GitHub's Dependabot examples](https://docs.github.com/en/code-security/dependabot/working-with-dependabot/automating-dependabot-with-github-actions) do. Public repositories block `pull_request_target` by default ([GitHub's policy](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target)). A Dependabot-triggered `pull_request` run gets a read-only `GITHUB_TOKEN` unless the workflow's `permissions:` raises it, as `pull-requests: write` does here, and only **Dependabot** secrets (this workflow needs none). Gate on the PR's author, not the forgeable `github.actor`.

```yaml
name: Dependabot major version review

on:
  pull_request:
    types: [opened, reopened]

permissions:
  pull-requests: write

jobs:
  review-major-bump:
    if: github.event.pull_request.user.login == 'dependabot[bot]'
    runs-on: ubuntu-latest
    steps:
      - name: Dependabot metadata
        id: metadata
        uses: dependabot/fetch-metadata@v2
        with:
          github-token: ${{ secrets.GITHUB_TOKEN }}

      - name: Ask Claude to review major upgrade
        if: steps.metadata.outputs.update-type == 'version-update:semver-major'
        uses: eledg/github-actions/review-major-upgrade@v1
        with:
          github-token: ${{ secrets.GITHUB_TOKEN }}
          pr-number: ${{ github.event.pull_request.number }}
          dependency-name: ${{ steps.metadata.outputs.dependency-names }}
          previous-version: ${{ steps.metadata.outputs.previous-version }}
          new-version: ${{ steps.metadata.outputs.new-version }}
          pr-body: ${{ github.event.pull_request.body }}
```

[`dependabot/fetch-metadata`](https://github.com/dependabot/fetch-metadata) is GitHub's own action for reading Dependabot PR metadata (dependency name, versions, and `update-type`) without parsing the PR title. For grouped updates it reports the highest-severity update type across the group, but its `previous-version`/`new-version` outputs come back blank — `pr-body` is passed through so Claude can fall back on Dependabot's own per-package version table in the PR description.

Requires `pull-requests: write` permission on the calling workflow, and the [Claude GitHub App](https://github.com/apps/claude) installed on the repository.

---

### Dependabot auto-merge

Add a workflow to any repo that uses Dependabot, so that patch and minor PRs merge themselves once required checks pass, and majors are left for review. Uses [`enable-auto-merge`](#enable-auto-merge) under the hood. Pair it with a Dependabot [`cooldown`](https://docs.github.com/en/code-security/dependabot/working-with-dependabot/dependabot-options-reference#cooldown-) so a release has been public for a few days before it can merge unattended.

Like the major version review, it triggers on `pull_request`. It needs a token other than `GITHUB_TOKEN` (see [`enable-auto-merge`](#enable-auto-merge)), and a Dependabot-triggered run gets only Dependabot secrets, so store that token as a **Dependabot secret** too (Settings → Secrets and variables → Dependabot), with the same name as the Actions secret. It never checks out the PR's code. It re-runs when Dependabot itself pushes to the PR (a rebase, or a grouped PR gaining another update), so auto-merge is turned off if the group now includes a major. Pushes by anyone else are skipped.

```yaml
name: Dependabot auto-merge

on:
  pull_request:
    types: [opened, reopened, synchronize]

permissions:
  contents: read
  pull-requests: read

jobs:
  auto-merge:
    if: >-
      github.event.pull_request.user.login == 'dependabot[bot]' &&
      (github.event.action != 'synchronize' || github.event.sender.login == 'dependabot[bot]')
    runs-on: ubuntu-latest
    steps:
      - name: Dependabot metadata
        id: metadata
        uses: dependabot/fetch-metadata@v3
        with:
          github-token: ${{ secrets.GITHUB_TOKEN }}

      - name: Enable auto-merge for patch and minor updates
        uses: eledg/github-actions/enable-auto-merge@v1
        with:
          github-token: ${{ secrets.PAT_TOKEN }}
          pr-number: ${{ github.event.pull_request.number }}
          update-type: ${{ steps.metadata.outputs.update-type }}
          recreate-dependabot-on-conflict: true
```

`recreate-dependabot-on-conflict` covers a race within one Dependabot run: a group PR is built against `main`, a sibling PR from the same run auto-merges first, and the group PR opens already conflicting on the lockfile. `@dependabot rebase` answers that such a PR is already up to date, so the action asks for `@dependabot recreate`, once.

For a grouped PR, `update-type` is the highest update type in the group, so a group containing a major is never auto-merged.

---

## Versioning

Consuming repos pin to a major version tag (e.g. `@v1`). Dependabot in each consuming repo will open PRs when a new version is published here.

To release a new version, push a tag:

```bash
git tag v1.x.x
git push origin v1.x.x
# Move the floating major tag
git tag -f v1
git push origin v1 --force
```

## Dependency updates

Upstream actions referenced in `.github/workflows/` are kept up to date by Dependabot (configured in `.github/dependabot.yml`), which runs weekly and groups all updates into a single PR.

Upstream actions referenced inside composite `action.yml` files are kept up to date by the `check-action-dependencies` workflow in this repo, which runs every Friday and opens a PR with any major-version bumps. Consuming repos can use the `check-action-dependencies` action to get the same coverage for their own composite actions.

Once Dependabot (or `check-action-dependencies`) opens a major-version-bump PR, consuming repos can add the [Dependabot major version review](#dependabot-major-version-review) workflow to have Claude check compatibility and fix what it safely can before a human reviews it.
