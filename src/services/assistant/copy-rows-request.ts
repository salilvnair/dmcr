/**
 * "Copy the products rows from test to prod that prod does not have": a question DMCR answers itself, by comparing the
 * table on both databases, instead of asking the AI to guess which rows are missing. Only a plain request with two
 * environments and a direction counts; anything else goes to the AI as before.
 */
export type CopyRequest = { source: string; target: string; /** the question also picks rows ("only the new ones", "where price > 10"): DMCR compares them all and says so */ conditions: boolean };

const ROWS = /\b(rows?|records?|data|entries|inserts?|dml|values)\b/i;
const VERB = /\b(copy|sync|synch?roni[sz]e|bring|move|push|promote|migrate|transfer|carry|insert|add|create|generate|write|make|get)\b/i;
const STRUCTURE = /\b(function|procedure|view|index|trigger|sequence|column|constraint|grant|permission|schema|ddl|definition|type|enum)s?\b/i;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function parseCopyRequest(text: string, envs: string[]): CopyRequest | null {
  const t = ` ${text.replace(/\s+/g, ' ').trim()} `;
  if (t.length > 600 || envs.length < 2) return null;
  // how to / why / what …: a question to answer, not work to do
  if (/^\s*(how|why|what|which|when|where|who|is|are|does|did|explain|show|list|compare|tell)\b/i.test(t)) return null;
  if (!VERB.test(t) || STRUCTURE.test(t)) return null;
  const names = [...envs].sort((a, b) => b.length - a.length);
  const one = `(${names.map(esc).join('|')})`, word = (s: string) => `(?<![\\w-])${s}(?![\\w-])`;
  const find = (re: string) => new RegExp(re, 'i').exec(t);
  const is = (s: string) => envs.find(e => e.toLowerCase() === s.toLowerCase())!;
  const the = '(?:the |our )?';
  let source = '', target = '';
  const direct = find(`\\bfrom ${the}${word(one)}(?: \\w+){0,3}? (?:in)?to ${the}${word(one)}`) ?? find(`${word(one)} ?(?:to|->|→|=>|into) ?${the}${word(one)}`);
  if (direct) { source = is(direct[1]); target = is(direct[2]); }
  else {
    const back = find(`\\b(?:in)?to ${the}${word(one)}.{0,60}?\\bfrom ${the}${word(one)}`);
    const missing = find(`\\b(?:in|on) ${the}${word(one)}.{0,40}?\\b(?:not|missing|isn't|aren't)\\b.{0,20}?${word(one)}`);
    const m = back ? { s: back[2], t: back[1] } : missing ? { s: missing[1], t: missing[2] } : null;
    if (!m) return null;
    source = is(m.s); target = is(m.t);
  }
  if (source === target) return null;
  // "copy products from test to prod" has no word for rows; "create …" needs one
  if (!ROWS.test(t) && !/\b(copy|sync|synch?roni[sz]e|bring|promote|transfer|migrate)\b/i.test(t)) return null;
  return { source, target, conditions: /\b(where|whose|only the|except|newer|older|between|top \d+|first \d+|last \d+|with (?!the))\b|(?<![-=])[<>]|=(?!>)/i.test(t) };
}

/** The tables a question names, longest name first; "product rows" finds products. */
export function tablesNamed(text: string, tables: string[]): string[] {
  let t = ` ${text.toLowerCase()} `;
  const out: string[] = [];
  for (const name of [...tables].sort((a, b) => b.length - a.length)) {
    const n = name.toLowerCase(), forms = [n, n.replace(/_/g, ' '), ...(n.endsWith('s') ? [n.slice(0, -1), n.slice(0, -1).replace(/_/g, ' ')] : [])];
    for (const f of forms) {
      const re = new RegExp(`(?<![\\w])${esc(f)}(?![\\w])`);
      if (f.length > 1 && re.test(t)) { out.push(name); t = t.replace(new RegExp(re, 'g'), ' '); break; }
    }
  }
  return out;
}
