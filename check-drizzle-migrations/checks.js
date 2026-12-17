/**
 * Checks on a Drizzle Kit (0.x) migrations folder that need no database: the journal's order, migrations already on
 * the base left untouched, and statements Postgres refuses inside a transaction.
 *
 * Drizzle's Postgres migrator (drizzle-orm 0.x, `PgDialect.migrate`) runs every pending migration in one transaction,
 * and applies only the journal entries whose `when` is greater than the last one it recorded. It never re-runs one it
 * has applied. These checks exist because of those three facts.
 */

const JOURNAL = 'meta/_journal.json';

/**
 * Join a folder and a file path without doubling or dropping the slash.
 * @param {string} folder
 * @param {string} file
 */
const joinPath = (folder, file) => `${folder.replace(/\/+$/, '')}/${file}`;

/**
 * Parse a journal's JSON, or return null when there is none.
 * @param {string | null} text
 * @returns {{ entries: Array<{ idx: number, when: number, tag: string }> } | null}
 */
const parseJournal = (text) => {
  if (text === null) {
    return null;
  }
  const journal = JSON.parse(text);
  if (!Array.isArray(journal.entries)) {
    throw new TypeError(`${JOURNAL} has no entries array`);
  }
  return journal;
};

/**
 * Check the journal at the PR's head against the one at its base.
 *
 * - Every entry on the base is still there, unchanged and in the same place.
 * - New entries follow on: `idx` counts up by one, and `when` is greater than every earlier entry's. The migrator skips
 *   an entry whose `when` is not greater than the last applied one, without an error.
 * - Every new entry has its SQL file, and every SQL file in the folder has an entry.
 *
 * @param {object} params
 * @param {string} params.migrationsPath - The migrations folder, relative to the repo root
 * @param {string | null} params.baseJournal - The base's journal text, or null when the base has none
 * @param {string | null} params.headJournal - The head's journal text, or null when the head has none
 * @param {string[]} params.headSqlFiles - The `.sql` files in the head's migrations folder, repo-relative
 * @returns {{ problems: Array<{ message: string, file?: string }>, newTags: string[] }}
 */
const checkJournal = ({ migrationsPath, baseJournal, headJournal, headSqlFiles }) => {
  const journalFile = joinPath(migrationsPath, JOURNAL);
  const problems = [];
  let base;
  let head;
  try {
    base = parseJournal(baseJournal);
    head = parseJournal(headJournal);
  } catch (error) {
    return { problems: [{ message: `${journalFile} is not valid: ${error.message}`, file: journalFile }], newTags: [] };
  }

  if (head === null) {
    if (base !== null) {
      problems.push({ message: `${journalFile} was deleted`, file: journalFile });
    } else if (headSqlFiles.length > 0) {
      problems.push({
        message: `${journalFile} is missing. This action supports Drizzle Kit 0.x's migrations folder, which has a journal.`,
        file: journalFile,
      });
    }
    return { problems, newTags: [] };
  }

  const baseEntries = base?.entries ?? [];
  baseEntries.forEach((entry, position) => {
    const now = head.entries[position];
    if (JSON.stringify(now) !== JSON.stringify(entry)) {
      problems.push({
        message: `Journal entry ${entry.tag} is already on the base branch, so it must not change, move or be removed`,
        file: journalFile,
      });
    }
  });

  const newEntries = head.entries.slice(baseEntries.length);
  let previous = baseEntries.at(-1);
  for (const entry of newEntries) {
    if (previous && entry.idx !== previous.idx + 1) {
      problems.push({
        message: `Journal entry ${entry.tag} has idx ${entry.idx}; it follows ${previous.tag} (idx ${previous.idx}), so it must be ${previous.idx + 1}`,
        file: journalFile,
      });
    }
    if (previous && !(entry.when > previous.when)) {
      problems.push({
        message: `Journal entry ${entry.tag} has when ${entry.when}, not later than ${previous.tag} (${previous.when}). The migrator would skip it wherever ${previous.tag} is applied. Delete it and generate it again.`,
        file: journalFile,
      });
    }
    previous = entry;
  }

  const tags = new Set(head.entries.map((entry) => entry.tag));
  for (const entry of newEntries) {
    const file = joinPath(migrationsPath, `${entry.tag}.sql`);
    if (!headSqlFiles.includes(file)) {
      problems.push({ message: `Journal entry ${entry.tag} has no ${file}`, file: journalFile });
    }
  }
  for (const file of headSqlFiles) {
    const tag = file.split('/').pop().replace(/\.sql$/, '');
    if (!tags.has(tag)) {
      problems.push({
        message: `${file} has no journal entry, so the migrator will never run it`,
        file,
      });
    }
  }

  return { problems, newTags: newEntries.map((entry) => entry.tag) };
};

/**
 * Files that were already in the migrations folder on the base and have since changed or gone. The journal is left
 * out: appending to it is how a migration is added, and `checkJournal` checks its existing entries.
 * @param {object} params
 * @param {string} params.migrationsPath
 * @param {Array<{ status: string, file: string }>} params.changes - `git diff --name-status --no-renames` lines
 * @returns {Array<{ message: string, file: string }>}
 */
const checkMergedMigrationsUnchanged = ({ migrationsPath, changes }) => {
  const prefix = joinPath(migrationsPath, '');
  const journalFile = joinPath(migrationsPath, JOURNAL);
  return changes
    .filter(({ file }) => file.startsWith(prefix) && file !== journalFile)
    .filter(({ status }) => status === 'M' || status === 'D' || status === 'T')
    .map(({ status, file }) => ({
      message: `${file} is already on the base branch and was ${status === 'D' ? 'deleted' : 'changed'}. The migrator never re-runs a migration it has applied, so add a new migration instead.`,
      file,
    }));
};

/**
 * Blank out comments and quoted text, keeping line breaks, so a keyword inside either is not mistaken for SQL.
 * Handles `--` and nested `/* *\/` comments, '...' strings (with '' escapes), "..." identifiers and $tag$ bodies.
 * @param {string} sql
 * @returns {string}
 */
const stripCommentsAndQuotes = (sql) => {
  const blank = (text) => text.replace(/[^\n]/g, ' ');
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const rest = sql.slice(i);
    let match;
    if (rest.startsWith('--')) {
      const end = rest.indexOf('\n');
      match = end === -1 ? rest : rest.slice(0, end);
    } else if (rest.startsWith('/*')) {
      let depth = 0;
      let j = 0;
      while (j < rest.length) {
        if (rest.startsWith('/*', j)) {
          depth += 1;
          j += 2;
        } else if (rest.startsWith('*/', j)) {
          depth -= 1;
          j += 2;
          if (depth === 0) break;
        } else {
          j += 1;
        }
      }
      match = rest.slice(0, j);
    } else if (rest[0] === "'" || rest[0] === '"') {
      const quote = rest[0];
      let j = 1;
      while (j < rest.length) {
        if (rest[j] === quote && rest[j + 1] === quote) {
          j += 2;
        } else if (rest[j] === quote) {
          j += 1;
          break;
        } else {
          j += 1;
        }
      }
      match = rest.slice(0, j);
    } else {
      const dollar = /^\$([A-Za-z_]\w*)?\$/.exec(rest);
      if (dollar) {
        const end = rest.indexOf(dollar[0], dollar[0].length);
        match = end === -1 ? rest : rest.slice(0, end + dollar[0].length);
      }
    }
    if (match) {
      out += blank(match);
      i += match.length;
    } else {
      out += sql[i];
      i += 1;
    }
  }
  return out;
};

// Statements Postgres documents as unable to run inside a transaction block.
const NON_TRANSACTIONAL = [
  { pattern: /\b(?:CREATE\s+(?:UNIQUE\s+)?|DROP\s+)INDEX\s+CONCURRENTLY\b/gi, what: 'INDEX CONCURRENTLY' },
  { pattern: /\bREINDEX\b[^;]*?\bCONCURRENTLY\b/gi, what: 'REINDEX CONCURRENTLY' },
  { pattern: /\bDETACH\s+PARTITION\b[^;]*?\bCONCURRENTLY\b/gi, what: 'DETACH PARTITION CONCURRENTLY' },
  { pattern: /(?<=^|;)\s*VACUUM\b/gi, what: 'VACUUM' },
  { pattern: /\b(?:CREATE|DROP)\s+DATABASE\b/gi, what: 'CREATE/DROP DATABASE' },
  { pattern: /\b(?:CREATE|DROP)\s+TABLESPACE\b/gi, what: 'CREATE/DROP TABLESPACE' },
  { pattern: /\bALTER\s+SYSTEM\b/gi, what: 'ALTER SYSTEM' },
];

/**
 * Statements in a migration that Postgres refuses inside a transaction block. Drizzle's migrator runs every pending
 * migration in one transaction, so any of these fails the deploy.
 * @param {string} file - Repo-relative path, for the report
 * @param {string} sql
 * @returns {Array<{ message: string, file: string, line: number }>}
 */
const checkTransactionSafe = (file, sql) => {
  const code = stripCommentsAndQuotes(sql);
  const problems = [];
  for (const { pattern, what } of NON_TRANSACTIONAL) {
    for (const match of code.matchAll(pattern)) {
      const offset = match.index + match[0].search(/\S/);
      const line = code.slice(0, offset).split('\n').length;
      problems.push({
        message: `${what} cannot run inside a transaction, and Drizzle's migrator runs every pending migration in one`,
        file,
        line,
      });
    }
  }
  return problems.sort((a, b) => a.line - b.line);
};

/**
 * Parse `git diff --name-status --no-renames` output.
 * @param {string} output
 * @returns {Array<{ status: string, file: string }>}
 */
const parseNameStatus = (output) =>
  output
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [status, file] = line.split('\t');
      return { status: status[0], file };
    });

module.exports = {
  checkJournal,
  checkMergedMigrationsUnchanged,
  checkTransactionSafe,
  joinPath,
  parseNameStatus,
  stripCommentsAndQuotes,
};
