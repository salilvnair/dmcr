/**
 * Where a change may go: "environments" in its meta.json, on its project or on its release (releases.json; test only
 * is ["test"], or ["dev", "test"]). None anywhere = every environment; more than one = what they all allow.
 * The runners apply the same rule (dmcr.ps1 Get-ChangeInfo, dmcr.sh info).
 */
export function cleanEnvs(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const seen = new Set<string>();
  const out = v.filter((x): x is string => typeof x === 'string').map(x => x.trim()).filter(x => x && !seen.has(x.toLowerCase()) && !!seen.add(x.toLowerCase()));
  return out.length ? out : undefined;
}

/** The environments all the given limits allow; undefined = every environment, [] = none they agree on. */
export function allowedEnvs(...limits: (string[] | undefined)[]): string[] | undefined {
  let out: string[] | undefined;
  for (const l of limits) {
    if (!l?.length) continue;
    const set = new Set(l.map(e => e.toLowerCase()));
    out = out ? out.filter(e => set.has(e.toLowerCase())) : [...l];
  }
  return out;
}
