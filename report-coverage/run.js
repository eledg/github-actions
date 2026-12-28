/* eslint-disable @typescript-eslint/no-require-imports */
/* eslint-disable global-require */

/**
 * The github-script step of report-coverage. Adds the lcov reports together, works out coverage on the lines the PR
 * changed, and reports it in one PR comment, the job summary and annotations. Fails the job below the threshold.
 * @param {object} params
 * @param {object} params.github - Octokit client from github-script
 * @param {object} params.context - Workflow context from github-script
 * @param {object} params.core - @actions/core from github-script
 * @param {NodeJS.ProcessEnv} [params.env]
 */
module.exports = async ({ github, context, core, env = process.env }) => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');
  const { buildFooter, upsertComment } = require('../shared/pr-comment');
  const { decide, measure, mergeReports, parseDiff, toHeadLine } = require('./coverage');
  const { MARKER, buildBody, buildSkippedBody, percent, plural } = require('./comment');

  const pr = context.payload.pull_request;
  if (!pr) throw new Error('report-coverage only runs on pull_request events');

  const git = (...args) =>
    execFileSync('git', ['-c', 'core.quotepath=off', ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  const diffArgs = ['diff', '--unified=0', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', '-M'];

  const headSha = pr.head.sha;
  const timestamp = new Date().toISOString().replace('T', ' ').substring(0, 19);
  const footer = buildFooter({ label: 'report-coverage', commitSha: headSha.substring(0, 7), timestamp });
  // A fork's token can't write.
  const canWrite = pr.head.repo?.full_name === `${context.repo.owner}/${context.repo.repo}`;

  const publish = async (body) => {
    await core.summary.addRaw(body.replace(MARKER, '')).write();
    if (env.COMMENT === 'false' || !canWrite) return;
    const id = await upsertComment({ github, prNumber: pr.number, repo: context.repo, marker: MARKER, body });
    core.setOutput('comment-id', String(id));
  };

  if (env.SKIPPED_REASON) {
    await publish(buildSkippedBody({ reason: env.SKIPPED_REASON, footer }));
    return;
  }

  /** One glob per line. Blank lines and # comments are left out. */
  const globs = (text = '') =>
    text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'));
  const number = (name, value) => {
    const parsed = Number(value);
    if (value?.trim() === '' || !Number.isFinite(parsed) || parsed < 0) throw new Error(`${name} must be a number`);
    return parsed;
  };
  const threshold = number('threshold', env.THRESHOLD);
  const minLines = number('min-lines', env.MIN_LINES);

  const reportGlobs = globs(env.REPORTS);
  if (reportGlobs.length === 0) throw new Error('reports is required');
  const reportFiles = new Set();
  for (const glob of reportGlobs) {
    const matches = fs.globSync(glob);
    // A missing report would read as untested code.
    if (matches.length === 0) throw new Error(`No coverage report matches ${glob}`);
    matches.forEach((file) => reportFiles.add(file));
  }
  const files = mergeReports([...reportFiles].map((file) => fs.readFileSync(file, 'utf8')));

  const sources = globs(env.SOURCES);
  const exclude = globs(env.EXCLUDE);
  const matches = (file) => (glob) => path.posix.matchesGlob(file, glob);
  const inScope = (file) => sources.some(matches(file)) && !exclude.some(matches(file));

  // On a pull_request event the checkout is the PR merged into its base, so its first parent is the base the tests ran
  // with. The event's own base SHA can be older, and would count other people's merged changes as this PR's.
  const parents = git('rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ').slice(1);
  const isMerge = parents.length === 2 && parents[1] === headSha;
  let base;
  try {
    base = isMerge ? git('rev-parse', '--verify', `${parents[0]}^{commit}`).trim() : git('merge-base', pr.base.sha, 'HEAD').trim();
  } catch {
    throw new Error("The PR's base isn't in the checkout. Check out with fetch-depth: 2, or 0 when `ref` is set.");
  }
  const { added } = parseDiff(git(...diffArgs, base, 'HEAD'));

  const result = measure({ files, added, inScope });
  const { status } = decide({ newCode: result.newCode, unmeasured: result.unmeasured, threshold, minLines });

  // The tests ran on the merge, but links and annotations point at the PR's head.
  const hunksFor = new Map();
  const headLine = (file, line) => {
    if (!isMerge) return line;
    if (!hunksFor.has(file)) hunksFor.set(file, parseDiff(git(...diffArgs, headSha, 'HEAD', '--', file)).hunks);
    return toHeadLine(hunksFor.get(file), line);
  };
  const headRange = (file, start, end) => {
    const range = [headLine(file, start), headLine(file, end)];
    return range.includes(null) ? null : range;
  };
  const encodePath = (file) =>
    file
      .split('/')
      .map((part) => encodeURIComponent(part).replace(/[()]/g, (c) => `%${c.charCodeAt(0).toString(16)}`))
      .join('/');
  const lineUrl = (file, start, end) => {
    const range = headRange(file, start, end);
    if (!range) return null;
    const anchor = range[0] === range[1] ? `L${range[0]}` : `L${range[0]}-L${range[1]}`;
    return `${context.serverUrl}/${context.repo.owner}/${context.repo.repo}/blob/${headSha}/${encodePath(file)}#${anchor}`;
  };

  core.setOutput('new-code-coverage', result.newCode.total ? percent(result.newCode).replace('%', '') : '');
  core.setOutput('overall-coverage', result.overall.total ? percent(result.overall).replace('%', '') : '');
  await publish(buildBody({ result, status, threshold, minLines, footer, lineUrl }));

  const annotations = result.changed.flatMap(({ file, uncovered, partial }) =>
    [
      ...uncovered.map(([start, end]) => ({
        range: headRange(file, start, end),
        message: start === end ? 'No test runs this line.' : 'No test runs these lines.',
      })),
      ...partial.map(({ line, missed, of }) => ({
        range: headRange(file, line, line),
        message: `Tests cover ${of - missed} of the ${of} branches on this line.`,
      })),
    ]
      .filter(({ range }) => range)
      .map(({ range, message }) => ({
        path: file,
        start_line: range[0],
        end_line: range[1],
        annotation_level: 'warning',
        title: 'Not covered by tests',
        message,
      })),
  );
  if (env.ANNOTATE !== 'false' && canWrite && annotations.length > 0) {
    // A check run of its own, because workflow commands stop at 10 annotations a step. The API takes 50 a request, and
    // adds each update's to the ones before. Neutral, because this job is what passes or fails.
    const batches = Array.from({ length: Math.ceil(annotations.length / 50) }, (_, i) =>
      annotations.slice(i * 50, (i + 1) * 50),
    );
    const output = (batch) => ({
      title: plural(annotations.length, 'gap'),
      summary: 'New code that the tests do not cover.',
      annotations: batch,
    });
    const { data: check } = await github.rest.checks.create({
      ...context.repo,
      name: env.CHECK_NAME,
      head_sha: headSha,
      status: 'completed',
      conclusion: 'neutral',
      output: output(batches[0]),
    });
    for (const batch of batches.slice(1)) {
      await github.rest.checks.update({ ...context.repo, check_run_id: check.id, output: output(batch) });
    }
  }

  if (status === 'fail') {
    core.setFailed(`Coverage on new code is ${percent(result.newCode)}, below ${threshold}%. The PR comment lists the gaps.`);
  } else if (status === 'unmeasured') {
    core.setFailed(`In no coverage report: ${result.unmeasured.join(', ')}`);
  }
};
