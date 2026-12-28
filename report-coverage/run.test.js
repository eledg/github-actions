// run.js against a real git repo in a temp folder, checked out as GitHub does for a pull_request event: the PR merged
// into its base. github-script's clients are faked.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const run = require('./run');
const { MARKER, buildBody } = require('./comment');

const numbered = (count, prefix = 'line') => Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}\n`).join('');
const lcov = (file, hits, branches = []) =>
  [
    `SF:${file}`,
    ...hits.map((hit, i) => `DA:${i + 1},${hit}`),
    ...branches.map((branch) => `BRDA:${branch}`),
    'end_of_record\n',
  ].join('\n');

/** `onBase` is committed to main after the PR branched, `onPr` on the PR, and HEAD is the two merged. */
const makeRepo = ({ onPr, onBase, reports }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'report-coverage-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  const write = (files) =>
    Object.entries(files).forEach(([file, text]) => {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    });
  const commit = (message) => {
    git('add', '-A');
    git('commit', '-qm', message, '--allow-empty');
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  write({ '.gitignore': 'coverage\n', 'src/old.ts': numbered(10) });
  commit('base');
  const oldBase = git('rev-parse', 'HEAD');
  git('checkout', '-qb', 'feature');
  write(onPr);
  commit('change');
  const head = git('rev-parse', 'HEAD');
  git('checkout', '-q', 'main');
  write(onBase ?? {});
  commit('someone else');
  git('checkout', '-q', '--detach');
  git('merge', '-q', '--no-ff', '-m', 'merge', 'feature');
  write(reports);
  return { dir, head, oldBase };
};

const runIn = async ({ dir, head, oldBase }, { env = {}, fork = false, existingComment = null } = {}) => {
  const calls = { created: [], updated: [], checks: [], failed: null, outputs: {}, summary: '' };
  const github = {
    paginate: async () => (existingComment ? [existingComment] : []),
    rest: {
      issues: {
        listComments: 'listComments',
        updateComment: async ({ comment_id: id, body }) => calls.updated.push({ id, body }),
        createComment: async ({ body }) => {
          calls.created.push(body);
          return { data: { id: 99 } };
        },
      },
      checks: {
        create: async (params) => {
          calls.checks.push(params);
          return { data: { id: 7 } };
        },
        update: async (params) => calls.checks.push(params),
      },
    },
  };
  const core = {
    setOutput: (name, value) => (calls.outputs[name] = value),
    setFailed: (message) => (calls.failed = message),
    summary: {
      addRaw(text) {
        calls.summary += text;
        return this;
      },
      write: async () => {},
    },
  };
  const context = {
    repo: { owner: 'acme', repo: 'shop' },
    serverUrl: 'https://github.com',
    payload: {
      pull_request: {
        number: 5,
        // As GitHub's event has it: where main was when the PR last changed.
        base: { sha: oldBase },
        head: { sha: head, repo: { full_name: fork ? 'someone/shop' : 'acme/shop' } },
      },
    },
  };
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    await run({
      github,
      context,
      core,
      env: {
        REPORTS: 'coverage/*.info',
        SOURCES: 'src/**/*.ts',
        EXCLUDE: '# tests\n**/*.test.ts\n',
        THRESHOLD: '80',
        MIN_LINES: '20',
        COMMENT: 'true',
        ANNOTATE: 'true',
        CHECK_NAME: 'Uncovered lines',
        SKIPPED_REASON: '',
        ...env,
      },
    });
  } finally {
    process.chdir(cwd);
  }
  return calls;
};

const hits = (covered, uncovered) => [...Array(covered).fill(1), ...Array(uncovered).fill(0)];

test('fails below the threshold, with the gaps in the comment, the summary and annotations', async () => {
  const repo = makeRepo({
    onPr: { 'src/app/(shop)/[id]/new.ts': numbered(20), 'src/new.test.ts': numbered(5) },
    reports: {
      'coverage/unit.info': lcov('src/app/(shop)/[id]/new.ts', hits(10, 10)),
      'coverage/integration.info': lcov('src/app/(shop)/[id]/new.ts', hits(15, 5), ['2,0,0,1', '2,0,1,0']),
    },
  });
  const calls = await runIn(repo);
  assert.match(calls.failed, /72\.7%, below 80%/);
  assert.equal(calls.created.length, 1);
  const [body] = calls.created;
  assert.ok(body.startsWith(MARKER));
  assert.match(body, /❌ \*\*72\.7% coverage on new code\*\* \(needs 80%\)/);
  const url = `https://github.com/acme/shop/blob/${repo.head}/src/app/%28shop%29/%5Bid%5D/new.ts`;
  assert.ok(body.includes(`| [16-20](${url}#L16-L20) | [2](${url}#L2) (1/2) |`), body);
  assert.doesNotMatch(body, /new\.test\.ts/);
  assert.match(calls.summary, /72\.7%/);
  assert.equal(calls.outputs['new-code-coverage'], '72.7');
  assert.equal(calls.checks.length, 1);
  assert.equal(calls.checks[0].conclusion, 'neutral');
  assert.equal(calls.checks[0].head_sha, repo.head);
  assert.deepEqual(
    calls.checks[0].output.annotations.map(({ start_line: start, end_line: end, message }) => [start, end, message]),
    [
      [16, 20, 'No test runs these lines.'],
      [2, 2, 'Tests cover 1 of the 2 branches on this line.'],
    ],
  );
});

test("leaves out what others merged, and points at the PR's own line numbers", async () => {
  const repo = makeRepo({
    onPr: { 'src/old.ts': `${numbered(10)}mine\n` },
    // Two lines above the PR's change, so its line 11 is line 13 of the merge; and an untested file that isn't the PR's.
    onBase: { 'src/old.ts': `theirs\ntheirs\n${numbered(10)}`, 'src/theirs.ts': numbered(30) },
    reports: {
      'coverage/unit.info': lcov('src/old.ts', [0, 0, ...hits(10, 1)]) + lcov('src/theirs.ts', hits(0, 30)),
    },
  });
  const calls = await runIn(repo);
  assert.equal(calls.failed, null);
  assert.match(calls.created[0], /New code: 0 of 1 lines/);
  assert.doesNotMatch(calls.created[0], /theirs\.ts/);
  assert.ok(calls.created[0].includes('src/old.ts#L11)'));
  assert.equal(calls.checks[0].output.annotations[0].start_line, 11);
});

test('a small change below the threshold passes, and says why', async () => {
  const repo = makeRepo({
    onPr: { 'src/new.ts': numbered(3) },
    reports: { 'coverage/unit.info': lcov('src/new.ts', hits(0, 3)) },
  });
  const calls = await runIn(repo);
  assert.equal(calls.failed, null);
  assert.match(calls.created[0], /fewer than 20 lines to cover/);
  assert.match((await runIn(repo, { env: { MIN_LINES: '0' } })).failed, /below 80%/);
});

test('updates its comment, and adds no check run, when everything is covered', async () => {
  const repo = makeRepo({
    onPr: { 'src/new.ts': numbered(30) },
    reports: { 'coverage/unit.info': lcov('src/new.ts', hits(30, 0)) },
  });
  const existingComment = { id: 42, user: { login: 'github-actions[bot]' }, body: `${MARKER} old` };
  const calls = await runIn(repo, { existingComment });
  assert.equal(calls.updated[0].id, 42);
  assert.match(calls.updated[0].body, /✅ \*\*100\.0% coverage/);
  assert.match(calls.updated[0].body, /1 changed file fully covered/);
  assert.deepEqual([calls.created, calls.checks, calls.failed], [[], [], null]);
});

test('passes when the PR changes no measured code', async () => {
  const repo = makeRepo({
    onPr: { 'README.md': 'docs\n' },
    reports: { 'coverage/unit.info': lcov('src/old.ts', hits(9, 1)) },
  });
  const calls = await runIn(repo);
  assert.equal(calls.failed, null);
  assert.match(calls.created[0], /No new lines to cover/);
  assert.match(calls.created[0], /Overall: 90\.0%/);
});

test('fails when a changed source file is in no report', async () => {
  const repo = makeRepo({
    onPr: { 'src/new.ts': numbered(3) },
    reports: { 'coverage/unit.info': lcov('src/old.ts', hits(10, 0)) },
  });
  const calls = await runIn(repo);
  assert.match(calls.failed, /In no coverage report: src\/new\.ts/);
  assert.match(calls.created[0], /1 changed file not measured/);
});

test('refuses to measure when a report glob matches nothing', async () => {
  const repo = makeRepo({ onPr: {}, reports: { 'coverage/unit.info': lcov('src/old.ts', hits(10, 0)) } });
  await assert.rejects(runIn(repo, { env: { REPORTS: 'coverage/*.info\nother/*.info' } }), /matches other/);
});

test('says why when skipped, without reading any report', async () => {
  const repo = makeRepo({ onPr: {}, reports: {} });
  const calls = await runIn(repo, { env: { SKIPPED_REASON: 'the tests failed.' } });
  assert.match(calls.created[0], /Not measured: the tests failed\./);
  assert.equal(calls.failed, null);
});

test('writes nothing to a PR from a fork, but still checks it', async () => {
  const repo = makeRepo({
    onPr: { 'src/new.ts': numbered(20) },
    reports: { 'coverage/unit.info': lcov('src/new.ts', hits(0, 20)) },
  });
  const calls = await runIn(repo, { fork: true });
  assert.deepEqual([calls.created, calls.checks], [[], []]);
  assert.match(calls.failed, /0\.0%/);
});

test('sends more than 50 annotations in batches', async () => {
  const alternating = Array.from({ length: 140 }, (_, i) => i % 2);
  const repo = makeRepo({
    onPr: { 'src/new.ts': numbered(140) },
    reports: { 'coverage/unit.info': lcov('src/new.ts', alternating) },
  });
  const calls = await runIn(repo);
  assert.deepEqual(calls.checks.map(({ output }) => output.annotations.length), [50, 20]);
  assert.equal(calls.checks[1].check_run_id, 7);
  assert.match(calls.created[0], /\+50 more/);
});

test('drops the links when they would make the comment too long', () => {
  const changed = Array.from({ length: 60 }, (_, i) => ({
    file: `src/some/long/folder/name/file-${i}.ts`,
    covered: 0,
    total: 40,
    lines: 40,
    uncovered: Array.from({ length: 40 }, (__, n) => [n * 3 + 1, n * 3 + 1]),
    partial: [],
  }));
  const total = { covered: 0, total: 2400, lines: 2400 };
  const body = buildBody({
    result: { changed, newCode: total, overall: total, unmeasured: [] },
    status: 'fail',
    threshold: 80,
    minLines: 20,
    footer: 'footer',
    lineUrl: (file, line) => `https://github.com/acme/shop/blob/${'a'.repeat(40)}/${file}#L${line}`,
  });
  assert.ok(body.length < 65_000);
  assert.doesNotMatch(body, /https:/);
  assert.match(body, /10 more files have gaps/);
});
