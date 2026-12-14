/**
 * The text of a table's current definition, from what the catalog says about it: the built-in MCP server's get_ddl
 * and the "Current definition" the DDL, DML and Freeform forms show are written the same way (pgsql_mcp too).
 * Names come already quoted (quote_ident), so a mixed-case column reads back as it is.
 */
export type ColumnDef = {
  name: string;
  type: string;
  notNull: boolean;
  /** default, or the expression of a generated column */
  def: string | null;
  /** GENERATED … AS IDENTITY: 'ALWAYS' | 'BY DEFAULT' */
  identity: string | null;
  /** GENERATED ALWAYS AS (…) STORED */
  generated: boolean;
};

export function columnLine(c: ColumnDef): string {
  const value = c.generated && c.def ? ` GENERATED ALWAYS AS (${c.def.replace(/^\(([\s\S]*)\)$/, (m, inner: string) => (balanced(inner) ? inner : m))}) STORED`
    : c.identity ? ` GENERATED ${c.identity} AS IDENTITY`
    : c.def ? ` DEFAULT ${c.def}` : '';
  return `${c.name} ${c.type}${value}${c.notNull ? ' NOT NULL' : ''}`;
}

/** True when the text closes every bracket it opens, and none it did not: its outer brackets were one pair. */
function balanced(s: string): boolean {
  let depth = 0;
  for (const ch of s) { if (ch === '(') depth++; else if (ch === ')' && --depth < 0) return false; }
  return depth === 0;
}

/** CREATE TABLE with its constraints, then its other indexes and its triggers; '' for a table without columns (there is none). */
export function tableDdlText(table: string, columns: ColumnDef[], constraints: { name: string; def: string }[], indexes: string[], triggers: string[] = []): string {
  if (!columns.length) return '';
  const lines = [...columns.map(c => `    ${columnLine(c)}`), ...constraints.map(c => `    CONSTRAINT ${c.name} ${c.def}`)];
  return `CREATE TABLE ${table} (\n${lines.join(',\n')}\n);\n${[...indexes, ...triggers].map(i => `\n${i};\n`).join('')}`;
}
