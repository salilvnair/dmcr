/**
 * How many rows a long list shows per page (Settings › Lists): 10 by default, or 15, 20, 25, 50, 100.
 * Every paged list (Releases changes, Runner results, the test picker, deploy previews) starts at this size,
 * and shows its search, filters and page footer once it has more rows than one page.
 * Saved with the extension's settings (DMCR Web and VS Code alike), cached here for the first paint.
 */
import { useSyncExternalStore } from 'react';
import { postMsg } from '../vscode';

export const PAGE_SIZES = [10, 15, 20, 25, 50, 100] as const;
export const DEFAULT_PAGE_SIZE = 10;
/** Releases › Deployments has its own: history is read in longer pages */
export const DEFAULT_DEPLOYMENTS_SIZE = 50;
export type ListPrefs = { pageSize: number; deploymentsPageSize: number };

const KEY = 'dmcr.listPrefs.v1';
const valid = (n: unknown): n is number => typeof n === 'number' && (PAGE_SIZES as readonly number[]).includes(n);

let prefs: ListPrefs = readCache();
const listeners = new Set<() => void>();

function readCache(): ListPrefs {
  try { const raw = localStorage.getItem(KEY); const p = raw ? JSON.parse(raw) : null; if (p) return { pageSize: valid(p.pageSize) ? p.pageSize : DEFAULT_PAGE_SIZE, deploymentsPageSize: valid(p.deploymentsPageSize) ? p.deploymentsPageSize : DEFAULT_DEPLOYMENTS_SIZE }; } catch { /* no storage */ }
  return { pageSize: DEFAULT_PAGE_SIZE, deploymentsPageSize: DEFAULT_DEPLOYMENTS_SIZE };
}

function commit(next: ListPrefs, persist: boolean) {
  prefs = next;
  try { localStorage.setItem(KEY, JSON.stringify(prefs)); } catch { /* still applied */ }
  if (persist) postMsg({ type: 'saveListPrefs', payload: prefs });
  listeners.forEach(l => l());
}

/** The saved preferences from the extension (init message). */
export function hydrateListPrefs(saved: Partial<ListPrefs> | undefined) {
  if (!saved) return;
  commit({ pageSize: valid(saved.pageSize) ? saved.pageSize : prefs.pageSize, deploymentsPageSize: valid(saved.deploymentsPageSize) ? saved.deploymentsPageSize : prefs.deploymentsPageSize }, false);
}

export function setPageSize(n: number) {
  if (valid(n)) commit({ ...prefs, pageSize: n }, true);
}

export function setDeploymentsPageSize(n: number) {
  if (valid(n)) commit({ ...prefs, deploymentsPageSize: n }, true);
}

export function useDeploymentsPageSize(): number {
  return useSyncExternalStore(cb => { listeners.add(cb); return () => listeners.delete(cb); }, () => prefs.deploymentsPageSize);
}

export function usePageSize(): number {
  return useSyncExternalStore(cb => { listeners.add(cb); return () => listeners.delete(cb); }, () => prefs.pageSize);
}
