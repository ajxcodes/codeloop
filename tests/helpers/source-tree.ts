/**
 * codeloop - source-tree test helper
 *
 * The architecture/presentation fitness suites assert on the SHAPE of a module
 * tree (case branches, single-definition literals). Since issue #547 those
 * modules are directories, so the suites read the whole tree through one
 * deterministic projection instead of a single file.
 *
 * `readSourceTree` is a pure, sorted concatenation: the same directory always
 * yields the same text on every filesystem, and a module added later is picked
 * up without touching the caller.
 */

const fs = require('node:fs');
const path = require('node:path');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

/** Lists every `.ts` file under `dir`, recursively, sorted by relative path. */
function listSourceFiles(dir: string): string[] {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listSourceFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      files.push(full);
    }
  }
  return files;
}

/**
 * Reads every `.ts` module under `relativeDir` (relative to the repo root) and
 * joins them with a newline, sorted by relative path.
 */
function readSourceTree(relativeDir: string): string {
  const root = path.join(PROJECT_ROOT, relativeDir);
  const files = listSourceFiles(root).sort((a, b) =>
    path.relative(root, a).localeCompare(path.relative(root, b))
  );
  return files.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
}

module.exports = { readSourceTree, listSourceFiles, PROJECT_ROOT };
