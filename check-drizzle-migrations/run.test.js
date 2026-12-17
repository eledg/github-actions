// run.js against a real git repo in a temp folder, with github-script's clients faked. Squawk runs for real, through
// npx, so the first run downloads it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const run = require('./run');
const { MARKER } = require('./comment');

const MIGRATIONS = 'packages/db/migrations';
const SCHEMA = 'packages/db/src/schema';
// The version the action pins, so the tests run what callers get.
const SQUAWK_VERSION = /squawk-version:[\s\S]*?default: (\S+)/.exec(
  fs.readFileSync(path.join(__dirname, 'action.yml'), 'utf8'),
)[1];

const entry = (idx, when, tag) => ({ idx, version: '7', when, tag, breakpoints: true });
const journal = (...entries) => `${JSON.stringify({ version: '7', dialect: 'postgresql', entries }, null, 2)}\n`;
const USERS = entry(0, 1000, '0000_create_users');
const POSTS = entry(1, 2000, '0001_add_posts');
const SAFE_POSTS = [
  'SET LOCAL lock_timeout = \'5s\';--> statement-breakpoint',
  'SET LOCAL statement_timeout = \'60s\';--> statement-breakpoint',
  'CREATE TABLE "posts" ("id" bigint PRIMARY KEY, "title" text NOT NULL);',
  '',
].join('\n');

/** A repo whose main has the users migration, on a branch where `change` has been committed. */
const makeRepo = (change) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-drizzle-migrations-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  write(`${SCHEMA}/users.ts`, 'export const users = {};\n');
  write(`${MIGRATIONS}/0000_create_users.sql`, 'CREATE TABLE "users" ("id" bigint PRIMARY KEY);\n');
  write(`${MIGRATIONS}/meta/0000_snapshot.json`, '{}\n');
  write(`${MIGRATIONS}/meta/_journal.json`, journal(USERS));
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD').trim();
  git('checkout', '-qb', 'feature');
  change(write);
  git('add', '-A');
  git('commit', '-qm', 'change', '--allow-empty');
  return { dir, base };
};

const addPosts = (sql) => (write) => {
  write(`${SCHEMA}/posts.ts`, 'export const posts = {};\n');
  write(`${MIGRATIONS}/0001_add_posts.sql`, sql);
  write(`${MIGRATIONS}/meta/0001_snapshot.json`, '{}\n');
  write(`${MIGRATIONS}/meta/_journal.json`, journal(USERS, POSTS));
};

/** Run run.js in `dir`, as a PR from the same repo unless `fork`, with an optional existing comment. */
const runIn = async ({ dir, base }, { env = {}, fork = false, existingComment = null, state = {} } = {}) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-drizzle-migrations-state-'));
  const files = {
    'check.status': '0\n',
    'check.log': "Everything's fine 🐶🔥\n",
    'generate.status': '0\n',
    'generate.log': 'No schema changes, nothing to migrate 😴\n',
    'generated.txt': '',
    'dirty-before.txt': '',
    ...state,
  };
  Object.entries(files).forEach(([name, text]) => fs.writeFileSync(path.join(stateDir, name), text));
  const summaryFile = path.join(stateDir, 'summary.md');
  fs.writeFileSync(summaryFile, '');

  const calls = { created: [], updated: [], errors: [], warnings: [], failed: null, outputs: {} };
  const github = {
    rest: {
      issues: {
        listComments: 'listComments',
        updateComment: async ({ comment_id: id, body }) => calls.updated.push({ id, body }),
        createComment: async ({ body }) => {
          calls.created.push(body);
          return { data: { id: 99 } };
        },
      },
    },
    paginate: async () => (existingComment ? [{ id: 7, user: { login: 'github-actions[bot]' }, body: existingComment }] : []),
  };
  const core = {
    setOutput: (name, value) => {
      calls.outputs[name] = value;
    },
    error: (message, props) => calls.errors.push({ message, ...props }),
    warning: (message, props) => calls.warnings.push({ message, ...props }),
    setFailed: (message) => {
      calls.failed = message;
    },
    summary: {
      text: '',
      addRaw(text) {
        this.text += text;
        return this;
      },
      async write() {
        fs.writeFileSync(summaryFile, this.text);
      },
    },
  };
  const context = {
    serverUrl: 'https://github.com',
    repo: { owner: 'acme', repo: 'app' },
    sha: 'f'.repeat(40),
    payload: {
      pull_request: {
        number: 5,
        head: { sha: 'a'.repeat(40), repo: { full_name: fork ? 'someone/app' : 'acme/app' } },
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
        BASE_SHA: base,
        SCHEMA_PATH: `${SCHEMA}/`,
        MIGRATIONS_PATH: `${MIGRATIONS}/`,
        PG_VERSION: '17',
        SQUAWK_VERSION,
        SQUAWK_CONFIG: '',
        FAIL_ON_LINT: 'true',
        COMMENT: 'true',
        GENERATE_COMMAND: 'pnpm --filter db exec drizzle-kit generate',
        STATE_DIR: stateDir,
        ...env,
      },
    });
  } finally {
    process.chdir(cwd);
  }
  calls.summary = fs.readFileSync(summaryFile, 'utf8');
  return calls;
};

test('a clean new migration passes and is commented with its SQL', async () => {
  const calls = await runIn(makeRepo(addPosts(SAFE_POSTS)));
  assert.equal(calls.failed, null, JSON.stringify(calls.errors));
  assert.equal(calls.outputs['has-changes'], 'true');
  assert.equal(calls.outputs['comment-id'], '99');
  assert.equal(calls.created.length, 1);
  assert.match(calls.created[0], /CREATE TABLE "posts"/);
  assert.match(calls.created[0], /\| Squawk lint \| ✅ no findings \|/);
  assert.match(calls.created[0], /\| Journal and merged migrations \| ✅/);
  assert.match(calls.created[0], /- `packages\/db\/src\/schema\/posts.ts`/);
  assert.ok(!calls.summary.includes(MARKER));
});

test('no changes comments to say so, updating an earlier comment', async () => {
  const repo = makeRepo(() => {});
  const fresh = await runIn(repo);
  assert.equal(fresh.failed, null);
  assert.equal(fresh.outputs['has-changes'], 'false');
  assert.equal(fresh.created.length, 1);
  assert.match(fresh.created[0], /No schema or migration changes/);
  assert.equal(fresh.outputs['comment-id'], '99');

  const earlier = await runIn(repo, { existingComment: `${MARKER}\nold` });
  assert.equal(earlier.created.length, 0);
  assert.equal(earlier.updated.length, 1);
  assert.match(earlier.updated[0].body, /No schema or migration changes/);
});

test('with comment-when-unchanged false, no changes creates no comment but still updates an earlier one', async () => {
  const repo = makeRepo(() => {});
  const env = { COMMENT_WHEN_UNCHANGED: 'false' };
  const fresh = await runIn(repo, { env });
  assert.equal(fresh.failed, null);
  assert.equal(fresh.created.length, 0);
  assert.equal(fresh.outputs['comment-id'], '');

  const earlier = await runIn(repo, { env, existingComment: `${MARKER}\nold` });
  assert.equal(earlier.updated.length, 1);
  assert.match(earlier.updated[0].body, /No schema or migration changes/);

  // A change, or a failed check, still gets a new comment.
  const changed = await runIn(makeRepo(addPosts(SAFE_POSTS)), { env });
  assert.equal(changed.created.length, 1);
});

test('drift fails even with no schema files changed, and is commented', async () => {
  const calls = await runIn(makeRepo(() => {}), {
    state: { 'generated.txt': `?? ${MIGRATIONS}/0001_new.sql\n`, 'generate.log': '\u001b[33mgenerated\u001b[0m' },
  });
  assert.match(calls.failed, /1 migration problem/);
  assert.equal(calls.created.length, 1);
  assert.match(calls.created[0], /the schema has changes with no migration: run `pnpm --filter db exec drizzle-kit generate`/);
  assert.match(calls.created[0], /```\ngenerated\n```/);
  assert.match(calls.created[0], /^- `packages\/db\/migrations\/0001_new.sql`$/m);
});

test('a failed drizzle-kit check or timed-out generate fails', async () => {
  const calls = await runIn(makeRepo(() => {}), {
    state: { 'check.status': '1\n', 'check.log': 'collision', 'generate.status': '124\n' },
  });
  assert.equal(calls.errors.length, 2);
  assert.match(calls.created[0], /`drizzle-kit check` failed/);
  assert.match(calls.created[0], /timed out/);
});

test('an edited merged migration and a CONCURRENTLY index fail, annotated on their files', async () => {
  const calls = await runIn(
    makeRepo((write) => {
      addPosts(`${SAFE_POSTS}CREATE INDEX CONCURRENTLY IF NOT EXISTS "posts_title_idx" ON "posts" ("title");\n`)(write);
      write(`${MIGRATIONS}/0000_create_users.sql`, 'CREATE TABLE "users" ("id" uuid PRIMARY KEY);\n');
    }),
  );
  const annotated = calls.errors.map(({ file, startLine }) => `${file}:${startLine ?? ''}`);
  assert.ok(annotated.includes(`${MIGRATIONS}/0000_create_users.sql:`), annotated.join('\n'));
  assert.ok(annotated.includes(`${MIGRATIONS}/0001_add_posts.sql:4`), annotated.join('\n'));
  assert.match(calls.created[0], /\| Runs in a transaction \| ❌/);
});

test('Squawk findings fail by default, and only warn with fail-on-lint false', async () => {
  const risky = `${SAFE_POSTS}ALTER TABLE "users" ADD COLUMN "age" bigint NOT NULL;\n`;
  const failing = await runIn(makeRepo(addPosts(risky)));
  assert.ok(failing.errors.some(({ message, file, startLine }) =>
    message.startsWith('adding-required-field') && file === `${MIGRATIONS}/0001_add_posts.sql` && startLine === 4));
  assert.match(failing.created[0], /\| Squawk lint \| ❌ 1 finding\(s\) \|/);

  const warning = await runIn(makeRepo(addPosts(risky)), { env: { FAIL_ON_LINT: 'false' } });
  assert.equal(warning.failed, null);
  assert.equal(warning.warnings.length, 1);
  assert.match(warning.created[0], /\| Squawk lint \| ⚠️ 1 finding\(s\) \|/);
});

test('a fork PR gets the job summary but no comment', async () => {
  const calls = await runIn(makeRepo(addPosts(SAFE_POSTS)), { fork: true });
  assert.equal(calls.created.length, 0);
  assert.match(calls.summary, /CREATE TABLE "posts"/);
});

test('generate output that does not say "nothing to migrate" fails, even when it exits 0', async () => {
  const repo = makeRepo(() => {});
  const prompt = await runIn(repo, {
    state: { 'generate.log': 'Error: Interactive prompts require a TTY terminal (process.stdin.isTTY ...)' },
  });
  assert.match(prompt.created[0], /needs to ask whether something was renamed/);
  assert.equal(prompt.errors.length, 1);

  const crashed = await runIn(repo, { state: { 'generate.log': "SyntaxError: Expected property name or '}' in JSON" } });
  assert.match(crashed.created[0], /\| Schema matches migrations \| ❌ `drizzle-kit generate` failed \|/);
  assert.match(crashed.created[0], /SyntaxError/);
});
