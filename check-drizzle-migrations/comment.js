/**
 * Builds the PR comment (and job summary) for check-drizzle-migrations.
 */

const MARKER = '<!-- check-drizzle-migrations -->';

// GitHub rejects a comment body over 65,536 characters; leave room for the footer.
const MAX_LENGTH = 65_000;

const ICONS = { pass: '✅', fail: '❌', warn: '⚠️', skip: '➖' };

// Where Squawk's own advice doesn't fit Drizzle's migrator, which runs every pending migration in one transaction.
const DRIZZLE_NOTES = {
  'require-concurrent-index-creation':
    "Drizzle's migrator can't run `CONCURRENTLY`. On a small table, ignore the rule and say why; on a large one, create the index concurrently outside the migrator first and make this migration `CREATE INDEX IF NOT EXISTS`.",
  'require-concurrent-index-deletion':
    "Drizzle's migrator can't run `CONCURRENTLY`. On a small table, ignore the rule and say why; on a large one, drop the index concurrently outside the migrator first and make this migration `DROP INDEX IF EXISTS`.",
  'require-lock-timeout':
    "Start the migration with `SET LOCAL lock_timeout = '…';--> statement-breakpoint`. It lasts until the migrator's transaction ends.",
  'require-statement-timeout':
    "Start the migration with `SET LOCAL statement_timeout = '…';--> statement-breakpoint`. It lasts until the migrator's transaction ends.",
};

/**
 * A code fence longer than any run of backticks in the text, so the text can't close it.
 * @param {string} text
 */
const fenceFor = (text) => {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  return '`'.repeat(Math.max(3, longest + 1));
};

/**
 * @param {string} text
 * @param {string} [language]
 */
const codeBlock = (text, language = '') => {
  const fence = fenceFor(text);
  return `${fence}${language}\n${text.replace(/\n+$/, '')}\n${fence}`;
};

/** Escape text for a Markdown table cell. */
const cell = (text) => String(text).replace(/\|/g, '\\|').replace(/\n/g, ' ');

/**
 * @typedef {object} Check
 * @property {string} name
 * @property {'pass' | 'fail' | 'warn' | 'skip'} status
 * @property {string} summary - One line for the table
 * @property {string[]} [problems] - Listed under the table when there are any
 * @property {string} [output] - Command output, shown collapsed
 */

/**
 * @param {object} params
 * @param {Check[]} params.checks
 * @param {string[]} params.schemaFiles - Changed schema files
 * @param {Array<{ file: string, sql: string }>} params.migrations - New migrations
 * @param {Array<{ file: string, line: number, rule: string, message: string, help?: string | null }>} params.findings
 * @param {string} params.footer
 * @param {(file: string) => string} params.fileUrl - Link to a file at the head commit
 * @param {boolean} [params.showSql] - Include each migration's SQL (dropped when the body is too long)
 */
const renderBody = ({ checks, schemaFiles, migrations, findings, footer, fileUrl, showSql = true }) => {
  const parts = [MARKER, '## 🗄️ Database migrations', ''];

  if (checks.length === 0) {
    parts.push('✅ No schema or migration changes in this PR.', '', footer);
    return parts.join('\n');
  }

  parts.push('| Check | Result |', '| --- | --- |');
  for (const check of checks) {
    parts.push(`| ${cell(check.name)} | ${ICONS[check.status]} ${cell(check.summary)} |`);
  }
  parts.push('');

  for (const check of checks) {
    if (check.problems?.length) {
      parts.push(`**${check.name}**`, '', ...check.problems.map((problem) => `- ${problem}`), '');
    }
    if (check.output) {
      parts.push(
        `<details><summary>${check.name}: output</summary>`,
        '',
        codeBlock(check.output),
        '',
        '</details>',
        '',
      );
    }
  }

  if (findings.length > 0) {
    parts.push('### Squawk findings', '');
    for (const finding of findings) {
      const rule = `[\`${finding.rule}\`](https://squawkhq.com/docs/${finding.rule})`;
      const help = DRIZZLE_NOTES[finding.rule] ?? (finding.help ? `${finding.help}.` : '');
      parts.push(`- \`${finding.file}:${finding.line}\` ${rule}: ${finding.message}. ${help}`.trimEnd());
    }
    parts.push(
      '',
      'Fix the SQL, or, where the finding is safe here, put `-- squawk-ignore <rule>` and the reason on the line above the statement.',
      '',
    );
  }

  if (schemaFiles.length > 0) {
    parts.push('### Schema files changed', '', ...schemaFiles.map((file) => `- \`${file}\``), '');
  }

  if (migrations.length > 0) {
    parts.push('### New migrations', '');
    for (const { file, sql } of migrations) {
      if (showSql) {
        parts.push(`<details><summary><code>${file}</code></summary>`, '', codeBlock(sql, 'sql'), '', '</details>', '');
      } else {
        parts.push(`- [\`${file}\`](${fileUrl(file)}) (too long to show here)`);
      }
    }
    if (!showSql) parts.push('');

    parts.push(
      '### Before merging',
      '',
      'Code and schema deploy separately, so for a while the deployed code runs against the other one:',
      '',
      '- [ ] The code deployed now still works once this migration has run',
      '- [ ] The new code works before this migration has run, or deploys only after it',
      '- [ ] A destructive step (drop, rename, type change) comes only after no deployed code uses the old shape',
      '- [ ] Statements that rewrite or lock a large table have been timed against production-sized data',
      '',
    );
  }

  parts.push(footer);
  return parts.join('\n');
};

/**
 * The comment body, under GitHub's size limit: first without the SQL (the files are linked instead), then cut short.
 * @param {Parameters<typeof renderBody>[0]} params
 * @returns {string}
 */
const buildBody = (params) => {
  const full = renderBody(params);
  if (full.length <= MAX_LENGTH) return full;
  const withoutSql = renderBody({ ...params, showSql: false });
  if (withoutSql.length <= MAX_LENGTH) return withoutSql;
  const note = `\n\n…cut short to fit in a comment; the job log has everything.\n\n${params.footer}`;
  return withoutSql.slice(0, MAX_LENGTH - note.length) + note;
};

module.exports = { MARKER, MAX_LENGTH, buildBody, codeBlock, fenceFor, renderBody };
