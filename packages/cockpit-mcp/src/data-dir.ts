import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Resolve bundled data in both the monorepo and the published npm package. */
export function resolveDataDir(moduleUrl: string): string {
  const envDir = process.env.COCKPIT_DATA_DIR;
  if (envDir) return envDir;

  const moduleDir = path.dirname(fileURLToPath(moduleUrl));
  const candidates = [
    // Published package: dist/<feature>/... -> package/data
    path.resolve(moduleDir, '../../data'),
    // Monorepo source: src/<feature>/... -> repository/data
    path.resolve(moduleDir, '../../../../data'),
  ];

  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0];
}
