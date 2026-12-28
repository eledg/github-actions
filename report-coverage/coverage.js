/**
 * Works out coverage the way SonarQube does: reports are added together per file, and
 * coverage = (covered lines + covered branches) / (lines + branches).
 */

/** Join a git or lcov path to the form both use: relative to the repo root, forward slashes. */
const normalise = (file) => file.replace(/\\/g, '/').replace(/^\.\//, '');

/**
 * @typedef {object} FileCoverage
 * @property {Map<number, number>} lines - Hits per coverable line
 * @property {Map<string, { line: number, taken: number }>} branches
 */

/**
 * Add lcov reports together. Hits add up, so a line any test run reached is covered.
 * @param {string[]} reports - The text of each lcov file
 * @returns {Map<string, FileCoverage>}
 */
const mergeReports = (reports) => {
  const files = new Map();
  for (const report of reports) {
    let current = null;
    for (const line of report.split(/\r?\n/)) {
      if (line.startsWith('SF:')) {
        const file = normalise(line.slice(3).trim());
        current = files.get(file) ?? { lines: new Map(), branches: new Map() };
        files.set(file, current);
      } else if (line.startsWith('DA:')) {
        const [number, hits] = line.slice(3).split(',').map(Number);
        current.lines.set(number, (current.lines.get(number) ?? 0) + hits);
      } else if (line.startsWith('BRDA:')) {
        const [number, block, branch, taken] = line.slice(5).split(',');
        const key = `${number},${block},${branch}`;
        // "-" means the line never ran.
        const hits = taken === '-' ? 0 : Number(taken);
        current.branches.set(key, { line: Number(number), taken: (current.branches.get(key)?.taken ?? 0) + hits });
      }
    }
  }
  return files;
};

/**
 * Read a `git diff --unified=0`. Lines are counted by each hunk's header, so a changed line that looks like a header
 * is never read as one.
 * @param {string} diff
 * @returns {{ added: Map<string, number[]>, hunks: Array<{ oldStart: number, oldCount: number, newStart: number, newCount: number }> }}
 */
const parseDiff = (diff) => {
  const added = new Map();
  const hunks = [];
  let file = null;
  let remaining = 0;
  for (const line of diff.split('\n')) {
    if (remaining > 0) {
      // "\ No newline at end of file" isn't one of the hunk's lines.
      if (!line.startsWith('\\')) remaining -= 1;
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      const [oldStart, oldCount, newStart, newCount] = [hunk[1], hunk[2] ?? 1, hunk[3], hunk[4] ?? 1].map(Number);
      hunks.push({ oldStart, oldCount, newStart, newCount });
      remaining = oldCount + newCount;
      if (file) added.get(file).push(...Array.from({ length: newCount }, (_, index) => newStart + index));
    } else if (line.startsWith('+++ ')) {
      // Git ends a path that has a space in it with a tab.
      const target = line.slice(4).replace(/\t$/, '');
      file = target === '/dev/null' ? null : target.replace(/^b\//, '');
      if (file) added.set(file, []);
    }
  }
  return { added, hunks };
};

/**
 * The line at the PR's head for a line of the merge commit the tests ran on, which differ when the base branch changed
 * the same file. Null for a line the PR's head doesn't have.
 * @param {ReturnType<typeof parseDiff>['hunks']} hunks - The file's diff from the PR's head to the merge commit
 * @param {number} line
 */
const toHeadLine = (hunks, line) => {
  let shift = 0;
  for (const { newStart, newCount, oldCount } of hunks) {
    // A hunk that only removes lines names the line before them.
    const start = newCount === 0 ? newStart + 1 : newStart;
    if (line < start) break;
    if (line < start + newCount) return null;
    shift += oldCount - newCount;
  }
  return line + shift;
};

/**
 * Ranges of lines, joined across lines with nothing to cover (blank lines, comments, types).
 * @param {number[]} lines - Sorted
 * @param {Set<number>} coverable - Every coverable line that may break a range
 * @returns {Array<[number, number]>}
 */
const toRanges = (lines, coverable) => {
  const ranges = [];
  for (const line of lines) {
    const last = ranges.at(-1);
    const joins =
      last && !Array.from({ length: line - last[1] - 1 }, (_, i) => last[1] + 1 + i).some((n) => coverable.has(n));
    if (joins) last[1] = line;
    else ranges.push([line, line]);
  }
  return ranges;
};

/** Count one file's lines and branches, on the lines `counts` accepts. */
const tally = ({ lines, branches }, counts) => {
  const lineHits = [...lines].filter(([line]) => counts(line)).map(([, hits]) => hits);
  const branchHits = [...branches.values()].filter(({ line }) => counts(line)).map(({ taken }) => taken);
  const all = [...lineHits, ...branchHits];
  return { covered: all.filter((hits) => hits > 0).length, total: all.length, lines: lineHits.length };
};

const sum = (tallies) =>
  tallies.reduce(
    (a, b) => ({ covered: a.covered + b.covered, total: a.total + b.total, lines: a.lines + b.lines }),
    { covered: 0, total: 0, lines: 0 },
  );

/**
 * @param {object} params
 * @param {Map<string, FileCoverage>} params.files
 * @param {Map<string, number[]>} params.added - Lines the PR added or changed, per file
 * @param {(file: string) => boolean} params.inScope
 */
const measure = ({ files, added, inScope }) => {
  const overall = sum([...files].filter(([file]) => inScope(file)).map(([, coverage]) => tally(coverage, () => true)));
  const changed = [];
  const unmeasured = [];
  for (const [file, addedLines] of added) {
    if (addedLines.length === 0 || !inScope(file)) continue;
    const coverage = files.get(file);
    if (!coverage) {
      unmeasured.push(file);
      continue;
    }
    const isNew = new Set(addedLines);
    const counts = tally(coverage, (line) => isNew.has(line));
    if (counts.total === 0) continue;

    const newLines = [...coverage.lines.keys()].filter((line) => isNew.has(line)).sort((a, b) => a - b);
    const missed = newLines.filter((line) => coverage.lines.get(line) === 0);
    // An unchanged line breaks a range too, so a range never takes in code the PR didn't touch.
    const last = newLines.at(-1) ?? 0;
    const breaks = new Set(Array.from({ length: last }, (_, i) => i + 1).filter((n) => !isNew.has(n)));
    newLines.forEach((line) => breaks.add(line));

    const byLine = new Map();
    for (const { line, taken } of coverage.branches.values()) {
      // A line that never ran is already listed as uncovered.
      if (!isNew.has(line) || coverage.lines.get(line) === 0) continue;
      const entry = byLine.get(line) ?? { line, missed: 0, of: 0 };
      entry.of += 1;
      if (taken === 0) entry.missed += 1;
      byLine.set(line, entry);
    }
    changed.push({
      file,
      ...counts,
      uncovered: toRanges(missed, breaks),
      partial: [...byLine.values()].filter((entry) => entry.missed > 0).sort((a, b) => a.line - b.line),
    });
  }
  return { overall, newCode: sum(changed), changed, unmeasured };
};

/**
 * Whether new code is covered well enough. Like SonarQube's quality gate, a change with few lines to cover isn't held
 * to the threshold, because one missed line would swing it.
 * @param {object} params
 * @param {{ covered: number, total: number, lines: number }} params.newCode
 * @param {string[]} params.unmeasured
 * @param {number} params.threshold - Percent
 * @param {number} params.minLines
 * @returns {{ status: 'pass' | 'fail' | 'small' | 'none' | 'unmeasured' }}
 */
const decide = ({ newCode, unmeasured, threshold, minLines }) => {
  if (unmeasured.length > 0) return { status: 'unmeasured' };
  if (newCode.total === 0) return { status: 'none' };
  if (newCode.covered * 100 >= threshold * newCode.total) return { status: 'pass' };
  return { status: newCode.lines < minLines ? 'small' : 'fail' };
};

module.exports = { decide, measure, mergeReports, parseDiff, toHeadLine, toRanges };
