const test = require('node:test');
const assert = require('node:assert/strict');

const { decide, measure, mergeReports, parseDiff, toHeadLine, toRanges } = require('./coverage');

const report = (file, lines, branches = []) =>
  [
    'TN:',
    `SF:${file}`,
    ...lines.map(([line, hits]) => `DA:${line},${hits}`),
    ...branches.map(([line, block, branch, taken]) => `BRDA:${line},${block},${branch},${taken}`),
    'end_of_record',
    '',
  ].join('\n');

test('mergeReports adds reports together per file, so a line or branch any run reached is covered', () => {
  const files = mergeReports([
    report('src/a.ts', [[1, 1], [2, 0], [3, 0]], [[2, 0, 0, 1], [2, 0, 1, '-']]),
    report('src/a.ts', [[1, 0], [2, 4], [3, 0]], [[2, 0, 0, 0], [2, 0, 1, 2]]),
    report('./src/b.ts', [[1, 0]]),
  ]);
  assert.deepEqual([...files.keys()], ['src/a.ts', 'src/b.ts']);
  assert.deepEqual([...files.get('src/a.ts').lines], [[1, 1], [2, 4], [3, 0]]);
  assert.deepEqual([...files.get('src/a.ts').branches.values()], [
    { line: 2, taken: 1 },
    { line: 2, taken: 2 },
  ]);
});

test('mergeReports keeps a file with nothing to cover, and reads Windows line endings', () => {
  const files = mergeReports(['SF:src/types.ts\r\nLF:0\r\nend_of_record\r\nSF:src/a.ts\r\nDA:1,1\r\nend_of_record\r\n']);
  assert.equal(files.get('src/types.ts').lines.size, 0);
  assert.equal(files.get('src/a.ts').lines.get(1), 1);
});

test('parseDiff reads the added lines of each file, and leaves out deleted files', () => {
  const diff = [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,0 +2,3 @@ context',
    '+one',
    // An added line that itself starts with "++ b/" must not read as a header.
    '+++ b/not-a-file.ts',
    '+three',
    '@@ -10 +13 @@',
    '-old',
    '+new',
    '@@ -20,2 +22,0 @@',
    '-gone',
    '--- a/gone',
    'diff --git a/src/old.ts b/src/old.ts',
    '--- a/src/old.ts',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-x',
    'diff --git a/src/with space.ts b/src/with space.ts',
    '--- /dev/null',
    '+++ b/src/with space.ts\t',
    '@@ -0,0 +1 @@',
    '+x',
    '',
  ].join('\n');
  const { added } = parseDiff(diff);
  assert.deepEqual([...added], [
    ['src/a.ts', [2, 3, 4, 13]],
    ['src/with space.ts', [1]],
  ]);
});

test('toHeadLine undoes the shift from lines the base branch added or removed', () => {
  // From the PR's head to the merge: 2 lines added after line 3, then 1 removed at line 10 (line 12 once shifted).
  const hunks = [
    { oldStart: 3, oldCount: 0, newStart: 4, newCount: 2 },
    { oldStart: 10, oldCount: 1, newStart: 11, newCount: 0 },
  ];
  assert.equal(toHeadLine(hunks, 3), 3);
  assert.equal(toHeadLine(hunks, 4), null);
  assert.equal(toHeadLine(hunks, 5), null);
  assert.equal(toHeadLine(hunks, 6), 4);
  assert.equal(toHeadLine(hunks, 11), 9);
  assert.equal(toHeadLine(hunks, 12), 11);
});

test('toRanges joins lines with only uncoverable lines between them', () => {
  assert.deepEqual(toRanges([3, 4, 7, 12], new Set([3, 4, 7, 9, 12])), [[3, 7], [12, 12]]);
  assert.deepEqual(toRanges([], new Set()), []);
});

const inScope = () => true;

test('measure counts lines and branches together, on new code and overall', () => {
  const files = mergeReports([
    report('src/a.ts', [[1, 1], [2, 1], [3, 0], [4, 1]], [[2, 0, 0, 1], [2, 0, 1, 0], [4, 1, 0, 1], [4, 1, 1, 1]]),
    report('src/untouched.ts', [[1, 1], [2, 1]]),
  ]);
  const result = measure({ files, added: new Map([['src/a.ts', [2, 3, 5]]]), inScope });
  // Lines 2 and 3 (one covered) and line 2's two branches (one covered). Line 5 has nothing to cover.
  assert.deepEqual(result.newCode, { covered: 2, total: 4, lines: 2 });
  assert.deepEqual(result.overall, { covered: 8, total: 10, lines: 6 });
  assert.deepEqual(result.changed, [
    {
      file: 'src/a.ts',
      covered: 2,
      total: 4,
      lines: 2,
      uncovered: [[3, 3]],
      partial: [{ line: 2, missed: 1, of: 2 }],
    },
  ]);
  assert.deepEqual(result.unmeasured, []);
});

test('measure lists a branch only on lines that ran: an uncovered line already says it', () => {
  const files = mergeReports([report('a.ts', [[1, 0]], [[1, 0, 0, '-'], [1, 0, 1, '-']])]);
  const { changed, newCode } = measure({ files, added: new Map([['a.ts', [1]]]), inScope });
  assert.deepEqual(changed[0].partial, []);
  assert.deepEqual(newCode, { covered: 0, total: 3, lines: 1 });
});

test('measure leaves out-of-scope files out of both figures, and names changed files no report has', () => {
  const files = mergeReports([report('src/a.ts', [[1, 1]]), report('src/a.test.ts', [[1, 0]])]);
  const added = new Map([
    ['src/a.test.ts', [1]],
    ['src/new.ts', [1, 2]],
    ['src/types.ts', []],
  ]);
  const result = measure({ files, added, inScope: (file) => !file.endsWith('.test.ts') });
  assert.deepEqual(result.overall, { covered: 1, total: 1, lines: 1 });
  assert.deepEqual(result.unmeasured, ['src/new.ts']);
  assert.deepEqual(result.changed, []);
});

const decideWith = (covered, total, lines, unmeasured = []) =>
  decide({ newCode: { covered, total, lines }, unmeasured, threshold: 80, minLines: 20 });

test('decide fails below the threshold, and never rounds up to it', () => {
  assert.equal(decideWith(80, 100, 60).status, 'pass');
  assert.equal(decideWith(79, 100, 60).status, 'fail');
  assert.equal(decideWith(7999, 10000, 6000).status, 'fail');
});

test('decide does not fail a change with fewer than the minimum lines to cover', () => {
  assert.equal(decideWith(0, 25, 19).status, 'small');
  assert.equal(decideWith(0, 25, 20).status, 'fail');
  assert.equal(decideWith(25, 25, 19).status, 'pass');
  assert.equal(decideWith(0, 0, 0).status, 'none');
});

test('decide fails when a changed file was not measured, however small the change', () => {
  assert.equal(decideWith(1, 1, 1, ['src/new.ts']).status, 'unmeasured');
});
