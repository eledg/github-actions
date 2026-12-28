/**
 * Builds the PR comment (and job summary) for report-coverage.
 */

const MARKER = '<!-- report-coverage -->';

// GitHub rejects a comment body over 65,536 characters.
const MAX_LENGTH = 65_000;
const MAX_FILES = 50;
const MAX_RANGES = 20;

/** A percentage to one decimal, rounded down so that a figure just short of the threshold never reads as reaching it. */
const percent = ({ covered, total }) => (total === 0 ? '–' : `${(Math.floor((covered * 1000) / total) / 10).toFixed(1)}%`);

const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;

/** Escape a path for a code span in a Markdown table cell. */
const cell = (text) => text.replace(/\|/g, '\\|');

/** The first MAX_RANGES entries, and how many more there are. */
const list = (entries) => {
  const shown = entries.slice(0, MAX_RANGES);
  const more = entries.length - shown.length;
  return [...shown, ...(more > 0 ? [`+${more} more`] : [])].join(', ') || '–';
};

const headline = ({ status, newCode, threshold, minLines, unmeasured }) => {
  const figure = `**${percent(newCode)} coverage on new code**`;
  switch (status) {
    case 'pass':
      return `✅ ${figure} (needs ${threshold}%)`;
    case 'fail':
      return `❌ ${figure} (needs ${threshold}%)`;
    case 'small':
      return `✅ ${figure}. That's below ${threshold}%, but a change with fewer than ${minLines} lines to cover isn't held to it.`;
    case 'none':
      return '✅ **No new lines to cover**';
    default:
      return `❌ **${plural(unmeasured.length, 'changed file')} not measured**`;
  }
};

const renderBody = ({ result, status, threshold, minLines, footer, lineUrl, links }) => {
  const { newCode, overall, changed, unmeasured } = result;
  const link = (file, start, end, text) => {
    const url = links ? lineUrl(file, start, end) : null;
    return url ? `[${text}](${url})` : text;
  };

  const parts = [
    MARKER,
    '## 🧪 Test coverage',
    '',
    headline({ status, newCode, threshold, minLines, unmeasured }),
    '',
    `New code: ${newCode.covered} of ${newCode.total} lines and branches covered. Overall: ${percent(overall)}.`,
    '',
  ];

  if (unmeasured.length > 0) {
    parts.push(
      "These changed files are in no coverage report, so nothing says whether they're tested. Have their package report coverage for every source file, or exclude them:",
      '',
      ...unmeasured.slice(0, MAX_FILES).map((file) => `- \`${file}\``),
      ...(unmeasured.length > MAX_FILES ? [`- and ${unmeasured.length - MAX_FILES} more`] : []),
      '',
    );
  }

  const gaps = changed
    .filter(({ covered, total }) => covered < total)
    .sort((a, b) => b.total - b.covered - (a.total - a.covered) || a.file.localeCompare(b.file));
  if (gaps.length > 0) {
    parts.push('| File | New code | Uncovered lines | Partly covered lines |', '| --- | ---: | --- | --- |');
    for (const { file, uncovered, partial, ...counts } of gaps.slice(0, MAX_FILES)) {
      const lines = uncovered.map(([start, end]) => link(file, start, end, start === end ? `${start}` : `${start}-${end}`));
      const branches = partial.map(({ line, missed, of }) => `${link(file, line, line, `${line}`)} (${of - missed}/${of})`);
      parts.push(`| \`${cell(file)}\` | ${percent(counts)} | ${list(lines)} | ${list(branches)} |`);
    }
    parts.push('');
    if (gaps.length > MAX_FILES) parts.push(`${gaps.length - MAX_FILES} more files have gaps.`, '');
    if (gaps.some(({ partial }) => partial.length > 0)) {
      parts.push('<sub>Partly covered: the line ran, but not every branch on it did (branches covered/total).</sub>', '');
    }
  }
  const full = changed.length - gaps.length;
  if (full > 0) parts.push(`${plural(full, 'changed file')} fully covered.`, '');
  parts.push(footer);
  return parts.join('\n');
};

/** The comment, without its links to each line if they make it too long for GitHub. */
const buildBody = (params) => {
  const body = renderBody({ ...params, links: true });
  return body.length <= MAX_LENGTH ? body : renderBody({ ...params, links: false });
};

const buildSkippedBody = ({ reason, footer }) =>
  [MARKER, '## 🧪 Test coverage', '', `➖ Not measured: ${reason}`, '', footer].join('\n');

module.exports = { MARKER, buildBody, buildSkippedBody, percent, plural };
