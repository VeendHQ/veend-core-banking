/**
 * Route file naming and version selection for the framework's route loader (G15).
 *
 * `users.ts` is unversioned and mounts at `/`. `users.v2.ts` mounts at `/v2`, and the highest version of
 * each route also mounts at `/`. "Highest" is numeric: v10 beats v9, and gaps (v1, v3) are fine.
 */

export interface RouteFile {
  /** Route name, e.g. `users`. */
  name: string;
  /** Version number for `name.vN.ts`; undefined for unversioned files. */
  version?: number;
  /** Import specifier relative to the routes directory, without extension, e.g. `users.v2`. */
  module: string;
}

const VERSIONED = /^([A-Za-z0-9_-]+)\.v([1-9]\d*)\.(ts|js)$/;
const UNVERSIONED = /^([A-Za-z0-9_-]+)\.(ts|js)$/;

/** Parse a file in the routes directory; null for files that are not routes (declarations, maps, junk). */
export function parseRouteFile(file: string): RouteFile | null {
  if (file.endsWith('.d.ts') || file.endsWith('.d.js')) return null;
  const v = VERSIONED.exec(file);
  if (v) return { name: v[1], version: Number(v[2]), module: `${v[1]}.v${v[2]}` };
  const u = UNVERSIONED.exec(file);
  if (u) return { name: u[1], module: u[1] };
  return null;
}

/** For each route name, the module of its highest version. */
export function latestVersionModules(files: readonly RouteFile[]): Map<string, string> {
  const best = new Map<string, RouteFile>();
  for (const f of files) {
    if (f.version === undefined) continue;
    const current = best.get(f.name);
    if (!current || (current.version ?? 0) < f.version) best.set(f.name, f);
  }
  return new Map([...best].map(([name, f]) => [name, f.module]));
}
