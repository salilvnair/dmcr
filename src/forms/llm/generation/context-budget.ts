/**
 * What goes to the AI when the definitions do not all fit: whole objects only, the ones the request changes first.
 * Half a function is worse than none (the AI fills in the rest), so what does not fit is named instead.
 */
export type Block = {
  /** heading the block stands under; blocks of one section stay together, in the order given */
  section: string;
  text: string;
  /** what it is, for "too big to include": orders (table) */
  label: string;
  /** lower goes first when there is not enough room: 0 = the request changes it */
  rank: number;
  /** the schema it is in: the database tools need it, the SQL does not */
  where?: string;
};

export function packBlocks(blocks: Block[], limit: number): { text: string; omitted: string[]; where: string[] } {
  const keep = new Set<Block>();
  let used = 0;
  for (const b of [...blocks].sort((a, z) => a.rank - z.rank)) {   // stable: the order given inside a rank
    const size = b.text.length + 2;
    if (used + size > limit) continue;   // a smaller one after it may still fit
    used += size;
    keep.add(b);
  }
  const sections = [...new Set(blocks.filter(b => keep.has(b)).map(b => b.section))];
  return {
    text: sections.map(s => `${s}\n${blocks.filter(b => keep.has(b) && b.section === s).map(b => b.text).join('\n\n')}`).join('\n\n'),
    omitted: [...new Set(blocks.filter(b => !keep.has(b)).map(b => b.label))],
    where: [...new Set(blocks.filter(b => !keep.has(b) && b.where).map(b => b.where!))],
  };
}

/** What the AI is told about what did not fit. */
export function omittedNote(omitted: string[], where: string[] = []): string {
  return omitted.length ? `\n\nNOT INCLUDED, too long for this request: ${omitted.join(', ')}. Do not guess what they look like: read one with the database tools (get_ddl${where.length ? `, schema ${where.join(' or ')}: for the tool only, SQL names no schema` : ''}) only when the change cannot be written without it.` : '';
}

/** The provider's way of saying the prompt is longer than the model takes. */
export function isPromptTooLong(e: unknown): boolean {
  return /context[ _-]?(?:length|window|size)|maximum context|too many (?:input )?tokens|(?:prompt|input|request|message)\s*(?:is|are|was)?\s*too (?:long|large)|exceeds? (?:the |your )?(?:model'?s? )?(?:token|context|maximum (?:input|prompt|number of tokens))|n_ctx|\b413\b/i
    .test(e instanceof Error ? `${e.message} ${String((e as { cause?: unknown }).cause ?? '')}` : String(e));
}
