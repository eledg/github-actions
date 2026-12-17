const test = require('node:test');
const assert = require('node:assert/strict');

const { MARKER, MAX_LENGTH, buildBody, codeBlock } = require('./comment');

const footer = '---\n<sub>footer</sub>';
const fileUrl = (file) => `https://example.com/blob/abc/${file}`;
const base = { checks: [], schemaFiles: [], migrations: [], findings: [], footer, fileUrl };

test('no checks says there is nothing to check', () => {
  const body = buildBody(base);
  assert.ok(body.startsWith(MARKER));
  assert.match(body, /No schema or migration changes/);
  assert.ok(body.endsWith(footer));
});

test('the body has the table, problems, findings, SQL and checklist', () => {
  const body = buildBody({
    ...base,
    checks: [
      { name: 'Migration history', status: 'pass', summary: 'fine' },
      { name: 'Squawk lint', status: 'fail', summary: '1 finding(s)' },
      { name: 'Journal | order', status: 'fail', summary: 'bad', problems: ['entry moved'], output: 'raw log' },
    ],
    schemaFiles: ['packages/db/src/schema/posts.ts'],
    migrations: [{ file: 'm/0001_add_posts.sql', sql: 'CREATE TABLE "posts" ();\n' }],
    findings: [
      { file: 'm/0001_add_posts.sql', line: 3, rule: 'ban-drop-column', message: 'dropping a column', help: null },
    ],
  });
  assert.match(body, /\| Migration history \| ✅ fine \|/);
  assert.match(body, /\| Journal \\\| order \| ❌ bad \|/);
  assert.match(body, /- entry moved/);
  assert.match(body, /<summary>Journal \| order: output<\/summary>/);
  assert.match(body, /`m\/0001_add_posts.sql:3` \[`ban-drop-column`\]\(https:\/\/squawkhq.com\/docs\/ban-drop-column\)/);
  assert.match(body, /```sql\nCREATE TABLE "posts" \(\);\n```/);
  assert.match(body, /- \[ \] The code deployed now still works/);
  assert.match(body, /- `packages\/db\/src\/schema\/posts.ts`/);
});

test('codeBlock uses a fence longer than any backticks inside', () => {
  assert.equal(codeBlock('a ``` b', 'sql'), '````sql\na ``` b\n````');
});

test('a body over the limit drops the SQL first, linking the files', () => {
  const body = buildBody({
    ...base,
    checks: [{ name: 'Migration history', status: 'pass', summary: 'fine' }],
    migrations: [{ file: 'm/0001_big.sql', sql: 'SELECT 1;\n'.repeat(MAX_LENGTH / 5) }],
  });
  assert.ok(body.length <= MAX_LENGTH);
  assert.match(body, /\[`m\/0001_big.sql`\]\(https:\/\/example.com\/blob\/abc\/m\/0001_big.sql\) \(too long to show here\)/);
  assert.ok(body.endsWith(footer));
});

test('a body still over the limit is cut short, keeping the footer', () => {
  const body = buildBody({
    ...base,
    checks: [{ name: 'Migration history', status: 'fail', summary: 'bad', output: 'x'.repeat(MAX_LENGTH * 2) }],
  });
  assert.ok(body.length <= MAX_LENGTH);
  assert.match(body, /cut short/);
  assert.ok(body.endsWith(footer));
});

test('a finding whose stock advice does not fit Drizzle gets a Drizzle note instead', () => {
  const body = buildBody({
    ...base,
    checks: [{ name: 'Squawk lint', status: 'fail', summary: '1 finding(s)' }],
    findings: [
      { file: 'm.sql', line: 2, rule: 'require-concurrent-index-creation', message: 'blocks writes', help: 'use `concurrently`' },
    ],
  });
  assert.match(body, /blocks writes\. Drizzle's migrator can't run `CONCURRENTLY`/);
  assert.ok(!body.includes('use `concurrently`'));
});
