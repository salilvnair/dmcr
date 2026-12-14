/**
 * The tables a deploy.sql changes, for checks that look them up in the database (Perf, Blast Radius,
 * Canary): ALTER TABLE [IF EXISTS] [ONLY] t, DROP TABLE [IF EXISTS] t, and
 * CREATE [UNIQUE] INDEX [CONCURRENTLY] [IF NOT EXISTS] [name] ON [ONLY] t. Names come back as written
 * (schema.table or table, quotes removed), in order, without repeats. Fill in ${schema} first.
 */
const IDENT = String.raw`(?:"[^"]+"|[A-Za-z_][\w$]*)`;
const QNAME = String.raw`(${IDENT}(?:\s*\.\s*${IDENT})?)`;
const PATTERNS = [
  new RegExp(String.raw`\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?` + QNAME, 'gi'),
  new RegExp(String.raw`\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?` + QNAME, 'gi'),
  new RegExp(String.raw`\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?:${IDENT}\s+)?ON\s+(?:ONLY\s+)?` + QNAME, 'gi'),
];

export function tablesInSql(sql: string): string[] {
  return namesIn(sql.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' '), PATTERNS);
}

function namesIn(text: string, patterns: RegExp[]): string[] {
  const found: { at: number; name: string }[] = [];
  for (const re of patterns) {
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) found.push({ at: m.index, name: m[1].replace(/\s*\.\s*/, '.').replace(/"/g, '') });
  }
  return [...new Set(found.sort((a, b) => a.at - b.at).map(f => f.name))];
}

const DATA_PATTERNS = [
  ...PATTERNS,
  new RegExp(String.raw`\bINSERT\s+INTO\s+` + QNAME, 'gi'),
  new RegExp(String.raw`\bDELETE\s+FROM\s+(?:ONLY\s+)?` + QNAME, 'gi'),
  new RegExp(String.raw`\bTRUNCATE\s+(?:TABLE\s+)?(?:ONLY\s+)?` + QNAME, 'gi'),
  // at the start of a statement or a CTE: not FOR UPDATE, ON CONFLICT DO UPDATE, BEFORE UPDATE ON
  new RegExp(String.raw`(?:^|[;(])\s*UPDATE\s+(?:ONLY\s+)?` + QNAME, 'gi'),
];

/**
 * The tables any statement of `sql` changes, its rows too (INSERT, UPDATE, DELETE, TRUNCATE): the forms show what they
 * look like now. ${schema} in front of a name is dropped; a function's body and quoted text are not looked at.
 */
export function tablesChangedBy(sql: string): string[] {
  const text = sql.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(\$(?:[A-Za-z_]\w*)?\$)[\s\S]*?\1/g, "''").replace(/'(?:[^']|'')*'/g, "''").replace(/\$\{schema\}\./g, '');
  return namesIn(text, DATA_PATTERNS);
}

/** The bare table name (no schema), as pg_class.relname stores it. */
export const relName = (qualified: string) => qualified.split('.').pop() ?? qualified;
