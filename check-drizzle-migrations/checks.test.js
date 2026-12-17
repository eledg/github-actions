const test = require('node:test');
const assert = require('node:assert/strict');

const {
  checkJournal,
  checkMergedMigrationsUnchanged,
  checkTransactionSafe,
  parseNameStatus,
  stripCommentsAndQuotes,
} = require('./checks');

const folder = 'packages/db/migrations';
const entry = (idx, when, tag) => ({ idx, version: '7', when, tag, breakpoints: true });
const journal = (...entries) => JSON.stringify({ version: '7', dialect: 'postgresql', entries });
const first = entry(0, 1000, '0000_create_users');
const second = entry(1, 2000, '0001_add_posts');
const sqlFor = (...tags) => tags.map((tag) => `${folder}/${tag}.sql`);

test('checkJournal passes a new entry that follows on', () => {
  const result = checkJournal({
    migrationsPath: folder,
    baseJournal: journal(first),
    headJournal: journal(first, second),
    headSqlFiles: sqlFor(first.tag, second.tag),
  });
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.newTags, [second.tag]);
});

test('checkJournal passes the first migration in a repo with none on the base', () => {
  const result = checkJournal({
    migrationsPath: `${folder}/`,
    baseJournal: null,
    headJournal: journal(first),
    headSqlFiles: sqlFor(first.tag),
  });
  assert.deepEqual(result.problems, []);
});

test('checkJournal fails a new entry whose when is not later than the last', () => {
  const backdated = entry(1, 1000, '0001_add_posts');
  const { problems } = checkJournal({
    migrationsPath: folder,
    baseJournal: journal(first),
    headJournal: journal(first, backdated),
    headSqlFiles: sqlFor(first.tag, backdated.tag),
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0].message, /would skip it/);
  assert.equal(problems[0].file, `${folder}/meta/_journal.json`);
});

test('checkJournal fails a gap in idx', () => {
  const skipped = entry(2, 2000, '0002_add_posts');
  const { problems } = checkJournal({
    migrationsPath: folder,
    baseJournal: journal(first),
    headJournal: journal(first, skipped),
    headSqlFiles: sqlFor(first.tag, skipped.tag),
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0].message, /must be 1/);
});

test('checkJournal fails a base entry that changed or went', () => {
  const edited = { ...first, when: 1500 };
  const changed = checkJournal({
    migrationsPath: folder,
    baseJournal: journal(first, second),
    headJournal: journal(edited, second),
    headSqlFiles: sqlFor(first.tag, second.tag),
  });
  assert.match(changed.problems[0].message, /0000_create_users is already on the base branch/);

  const removed = checkJournal({
    migrationsPath: folder,
    baseJournal: journal(first, second),
    headJournal: journal(first),
    headSqlFiles: sqlFor(first.tag),
  });
  assert.match(removed.problems[0].message, /0001_add_posts is already on the base branch/);
});

test('checkJournal fails an entry with no SQL file, and a SQL file with no entry', () => {
  const { problems } = checkJournal({
    migrationsPath: folder,
    baseJournal: journal(first),
    headJournal: journal(first, second),
    headSqlFiles: sqlFor(first.tag, '0002_stray'),
  });
  assert.deepEqual(
    problems.map((problem) => problem.message),
    [
      `Journal entry 0001_add_posts has no ${folder}/0001_add_posts.sql`,
      `${folder}/0002_stray.sql has no journal entry, so the migrator will never run it`,
    ],
  );
});

test('checkJournal fails a missing or invalid journal', () => {
  const missing = checkJournal({ migrationsPath: folder, baseJournal: null, headJournal: null, headSqlFiles: sqlFor(first.tag) });
  assert.match(missing.problems[0].message, /is missing/);

  const deleted = checkJournal({ migrationsPath: folder, baseJournal: journal(first), headJournal: null, headSqlFiles: [] });
  assert.match(deleted.problems[0].message, /was deleted/);

  const invalid = checkJournal({ migrationsPath: folder, baseJournal: journal(first), headJournal: '{', headSqlFiles: [] });
  assert.match(invalid.problems[0].message, /is not valid/);

  const none = checkJournal({ migrationsPath: folder, baseJournal: null, headJournal: null, headSqlFiles: [] });
  assert.deepEqual(none.problems, []);
});

test('checkMergedMigrationsUnchanged fails edits and deletions, not additions or the journal', () => {
  const changes = parseNameStatus(
    [
      `M\t${folder}/0000_create_users.sql`,
      `D\t${folder}/meta/0000_snapshot.json`,
      `A\t${folder}/0001_add_posts.sql`,
      `M\t${folder}/meta/_journal.json`,
      'M\tpackages/db/src/schema/users.ts',
    ].join('\n'),
  );
  const problems = checkMergedMigrationsUnchanged({ migrationsPath: folder, changes });
  assert.deepEqual(
    problems.map(({ file }) => file),
    [`${folder}/0000_create_users.sql`, `${folder}/meta/0000_snapshot.json`],
  );
  assert.match(problems[0].message, /was changed/);
  assert.match(problems[1].message, /was deleted/);
});

test('checkTransactionSafe finds statements Postgres refuses in a transaction, with their lines', () => {
  const sql = [
    'CREATE TABLE "posts" ("id" bigint PRIMARY KEY);--> statement-breakpoint',
    'CREATE UNIQUE INDEX CONCURRENTLY "posts_id_idx" ON "posts" ("id");--> statement-breakpoint',
    'DROP INDEX CONCURRENTLY IF EXISTS "old_idx";--> statement-breakpoint',
    'REINDEX TABLE CONCURRENTLY "posts";--> statement-breakpoint',
    'ALTER TABLE "events" DETACH PARTITION "events_2020" CONCURRENTLY;--> statement-breakpoint',
    'VACUUM "posts";',
  ].join('\n');
  const problems = checkTransactionSafe('m.sql', sql);
  assert.deepEqual(
    problems.map(({ line }) => line),
    [2, 3, 4, 5, 6],
  );
  assert.match(problems[0].message, /INDEX CONCURRENTLY cannot run inside a transaction/);
});

test('checkTransactionSafe ignores keywords in comments, strings and identifiers', () => {
  const sql = [
    '-- CREATE INDEX CONCURRENTLY later, outside the migration',
    '/* VACUUM /* nested */ ANALYZE */',
    `COMMENT ON TABLE "posts" IS 'run VACUUM; and CREATE INDEX CONCURRENTLY by hand';`,
    'CREATE INDEX "concurrently" ON "posts" ("id");',
    'CREATE FUNCTION f() RETURNS void AS $body$ VACUUM; $body$ LANGUAGE sql;',
  ].join('\n');
  assert.deepEqual(checkTransactionSafe('m.sql', sql), []);
});

test('stripCommentsAndQuotes keeps line breaks and escaped quotes', () => {
  const stripped = stripCommentsAndQuotes("SELECT 'it''s\nfine'; -- note\nSELECT 1;");
  assert.equal(stripped.split('\n').length, 3);
  assert.ok(stripped.endsWith('SELECT 1;'));
  assert.ok(!stripped.includes('fine'));
});
