/* eslint-disable @typescript-eslint/no-require-imports */
/* eslint-disable global-require */

/**
 * The github-script step of check-drizzle-migrations. The steps before it ran `drizzle-kit check` and
 * `drizzle-kit generate` and left their results in STATE_DIR; this runs the checks that need only git and Squawk,
 * reports everything in one PR comment and the job summary, and fails the job if any check failed.
 * @param {object} params
 * @param {object} params.github - Octokit client from github-script
 * @param {object} params.context - Workflow context from github-script
 * @param {object} params.core - @actions/core from github-script
 * @param {NodeJS.ProcessEnv} [params.env]
 */
module.exports = async ({ github, context, core, env = process.env }) => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { execFileSync, spawnSync } = require('node:child_process');
  const { buildFooter, upsertComment } = require('../shared/pr-comment');
  const {
    checkJournal,
    checkMergedMigrationsUnchanged,
    checkTransactionSafe,
    joinPath,
    parseNameStatus,
  } = require('./checks');
  const { MARKER, buildBody } = require('./comment');

  const migrationsPath = env.MIGRATIONS_PATH.replace(/\/+$/, '');
  const schemaPath = env.SCHEMA_PATH.replace(/\/+$/, '');
  const stateDir = env.STATE_DIR;
  const failOnLint = env.FAIL_ON_LINT !== 'false';
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const readState = (name) => {
    const file = path.join(stateDir, name);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  };
  // drizzle-kit colours its output even without a terminal.
  const stripAnsi = (text) => text.replace(/\u001b\[[0-9;]*m/g, '').trim();

  /** @type {import('./comment').Check[]} */
  const checks = [];
  /** Problems that fail the job, annotated on their file. */
  const errors = [];
  const fail = (problems) => errors.push(...problems);

  // 1. The migration history, from `drizzle-kit check` in an earlier step.
  // As with generate below, its success line is required as well as exit code 0.
  const historyOk =
    readState('check.status').trim() === '0' && stripAnsi(readState('check.log')).includes("Everything's fine");
  checks.push({
    name: 'Migration history',
    status: historyOk ? 'pass' : 'fail',
    summary: historyOk ? '`drizzle-kit check` found no collisions' : '`drizzle-kit check` failed',
    output: historyOk ? undefined : stripAnsi(readState('check.log')),
  });
  if (!historyOk) fail([{ message: '`drizzle-kit check` failed; its output is in the job summary' }]);

  // 2. Drift, from `drizzle-kit generate` in an earlier step: anything it wrote is a migration nobody committed.
  const generateStatus = readState('generate.status').trim();
  const dirtyBefore = readState('dirty-before.txt').trim();
  const generated = readState('generated.txt').split('\n').filter(Boolean);
  const generateLog = stripAnsi(readState('generate.log'));
  // drizzle-kit 0.31 prints some failures (a malformed snapshot, a rename prompt with no terminal) and still exits 0,
  // so only its own "nothing to migrate" line counts as a pass.
  const nothingToMigrate = generateLog.includes('No schema changes, nothing to migrate');
  let drift;
  if (dirtyBefore) {
    drift = {
      status: 'fail',
      summary: 'the migrations folder had uncommitted changes before the check',
      problems: dirtyBefore.split('\n').map((line) => `\`${line.slice(3)}\``),
    };
  } else if (generateStatus === '124') {
    drift = {
      status: 'fail',
      summary: '`drizzle-kit generate` timed out, probably asking whether a column or table was renamed',
    };
  } else if (generated.length > 0) {
    drift = {
      status: 'fail',
      summary: `the schema has changes with no migration: run \`${env.GENERATE_COMMAND}\` and commit the result`,
      // `git status --porcelain` lines: a two-letter status, a space, then the path.
      problems: generated.map((line) => `\`${line.slice(3)}\``),
    };
  } else if (generateLog.includes('Interactive prompts require a TTY')) {
    drift = {
      status: 'fail',
      summary: `the schema has changes with no migration, and \`drizzle-kit generate\` needs to ask whether something was renamed: run \`${env.GENERATE_COMMAND}\` and commit the result`,
    };
  } else if (generateStatus !== '0' || !nothingToMigrate) {
    drift = { status: 'fail', summary: '`drizzle-kit generate` failed' };
  } else {
    drift = { status: 'pass', summary: '`drizzle-kit generate` has nothing to add' };
  }
  checks.push({
    name: 'Schema matches migrations',
    ...drift,
    output: drift.status === 'pass' ? undefined : generateLog,
  });
  if (drift.status === 'fail') fail([{ message: `Schema matches migrations: ${drift.summary}` }]);

  // What changed since the base: where the PR left its base branch, or the commit before a push.
  const zeroSha = /^0+$/;
  let base = '';
  if (env.BASE_SHA && !zeroSha.test(env.BASE_SHA)) {
    try {
      base = git('merge-base', env.BASE_SHA, 'HEAD').trim();
    } catch {
      throw new Error(
        `No merge base between ${env.BASE_SHA} and HEAD. Check out with fetch-depth: 0 so the base is in the history.`,
      );
    }
  }
  const changes = base
    ? parseNameStatus(git('diff', '--name-status', '--no-renames', base, 'HEAD', '--', migrationsPath, schemaPath))
    : [];
  const inFolder = (file, folder) => file.startsWith(`${folder}/`);
  const isTopLevelSql = (file) => path.posix.dirname(file) === migrationsPath && file.endsWith('.sql');
  const schemaFiles = changes.filter(({ file }) => inFolder(file, schemaPath)).map(({ file }) => file);
  const newSqlFiles = changes
    .filter(({ status, file }) => status === 'A' && isTopLevelSql(file))
    .map(({ file }) => file);
  const hasChanges = changes.length > 0;
  core.setOutput('has-changes', String(hasChanges));

  if (hasChanges) {
    // 3. The journal's order, and nothing already on the base edited.
    const showAtBase = (file) => {
      try {
        git('cat-file', '-e', `${base}:${file}`);
      } catch {
        return null;
      }
      return git('show', `${base}:${file}`);
    };
    const journalFile = joinPath(migrationsPath, 'meta/_journal.json');
    const headSqlFiles = git('ls-files', '--', migrationsPath).split('\n').filter(isTopLevelSql);
    const journal = checkJournal({
      migrationsPath,
      baseJournal: showAtBase(journalFile),
      headJournal: fs.existsSync(journalFile) ? fs.readFileSync(journalFile, 'utf8') : null,
      headSqlFiles,
    });
    const history = [...checkMergedMigrationsUnchanged({ migrationsPath, changes }), ...journal.problems];
    checks.push({
      name: 'Journal and merged migrations',
      status: history.length ? 'fail' : 'pass',
      summary: history.length
        ? `${history.length} problem(s)`
        : 'new entries follow on, and nothing already merged changed',
      problems: history.map((problem) => problem.message),
    });
    fail(history);
  }

  const migrations = newSqlFiles.map((file) => ({ file, sql: fs.readFileSync(file, 'utf8') }));
  let findings = [];
  if (migrations.length > 0) {
    // 4. Nothing Postgres refuses inside the migrator's one transaction.
    const unsafe = migrations.flatMap(({ file, sql }) => checkTransactionSafe(file, sql));
    checks.push({
      name: 'Runs in a transaction',
      status: unsafe.length ? 'fail' : 'pass',
      summary: unsafe.length ? `${unsafe.length} statement(s) can't run in a transaction` : 'every statement can',
      problems: unsafe.map(({ file, line, message }) => `\`${file}:${line}\` ${message}`),
    });
    fail(unsafe);

    // 5. Squawk, from the migrations folder so it finds the nearest .squawk.toml above it.
    const squawkArgs = [
      '--yes',
      `squawk-cli@${env.SQUAWK_VERSION}`,
      '--reporter',
      'json',
      '--assume-in-transaction',
      ...(env.PG_VERSION ? ['--pg-version', env.PG_VERSION] : []),
      ...(env.SQUAWK_CONFIG ? ['--config', path.resolve(env.SQUAWK_CONFIG)] : []),
      ...newSqlFiles.map((file) => path.posix.basename(file)),
    ];
    const squawk = spawnSync('npx', squawkArgs, { cwd: migrationsPath, encoding: 'utf8' });
    let parsed;
    try {
      parsed = JSON.parse(squawk.stdout);
    } catch {
      parsed = null;
    }
    if (!Array.isArray(parsed)) {
      checks.push({
        name: 'Squawk lint',
        status: 'fail',
        summary: 'Squawk did not run',
        output: [squawk.error?.message, squawk.stdout, squawk.stderr].filter(Boolean).join('\n'),
      });
      fail([{ message: 'Squawk did not run; see the job log' }]);
    } else {
      findings = parsed.map((finding) => ({
        file: joinPath(migrationsPath, finding.file),
        line: finding.line + 1, // Squawk counts lines from 0
        rule: finding.rule_name,
        message: finding.message,
        help: finding.help,
      }));
      const status = findings.length === 0 ? 'pass' : failOnLint ? 'fail' : 'warn';
      checks.push({
        name: 'Squawk lint',
        status,
        summary: findings.length ? `${findings.length} finding(s)` : 'no findings',
      });
      const lintProblems = findings.map(({ file, line, rule, message }) => ({
        message: `${rule}: ${message}`,
        file,
        line,
      }));
      if (failOnLint) {
        fail(lintProblems);
      } else {
        lintProblems.forEach(({ message, file, line }) => core.warning(message, { file, startLine: line }));
      }
    }
  }

  // Report. When the schema and migrations didn't change and every check passed, the comment says so. Unless
  // comment-when-unchanged is 'false', that is a new comment too; either way an earlier one is updated, so it never
  // describes a migration since removed.
  const pr = context.payload.pull_request;
  const headSha = pr?.head.sha ?? context.sha;
  const timestamp = new Date().toISOString().replace('T', ' ').substring(0, 19);
  const footer = buildFooter({ label: 'check-drizzle-migrations', commitSha: headSha.substring(0, 7), timestamp });
  const quiet = !hasChanges && errors.length === 0;
  const body = buildBody({
    checks: quiet ? [] : checks,
    schemaFiles,
    migrations,
    findings,
    footer,
    fileUrl: (file) => `${context.serverUrl}/${context.repo.owner}/${context.repo.repo}/blob/${headSha}/${file}`,
  });
  await core.summary.addRaw(body.replace(MARKER, '')).write();

  const sameRepo = pr && pr.head.repo?.full_name === `${context.repo.owner}/${context.repo.repo}`;
  if (env.COMMENT !== 'false' && sameRepo) {
    const commentId = await upsertComment({
      github,
      prNumber: pr.number,
      repo: context.repo,
      marker: MARKER,
      body,
      create: !quiet || env.COMMENT_WHEN_UNCHANGED !== 'false',
    });
    core.setOutput('comment-id', commentId === null ? '' : String(commentId));
  }

  for (const { message, file, line } of errors) {
    core.error(message, file ? { file, startLine: line } : undefined);
  }
  if (errors.length > 0) {
    core.setFailed(`${errors.length} migration problem(s); see the annotations and the job summary`);
  }
};
