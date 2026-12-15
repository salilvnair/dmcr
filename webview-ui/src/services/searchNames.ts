/** How many search results a name picker shows: a real database has hundreds, so the rest needs more typing */
export const MOST_RESULTS = 8;
/** What was searched for, names that start with it first. Nothing typed = nothing shown. */
export function searchNames<T extends { name: string }>(list: T[], typed: string): T[] {
  const q = typed.trim().toLowerCase(), at = (t: T) => t.name.toLowerCase().indexOf(q);
  return q ? list.filter(t => at(t) >= 0).sort((a, b) => Number(at(a) > 0) - Number(at(b) > 0) || a.name.localeCompare(b.name)) : [];
}
