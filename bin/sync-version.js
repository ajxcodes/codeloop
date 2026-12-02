#!/usr/bin/env node
'use strict';

/**
 * Single-sources the package version (issue #569).
 *
 * `package.json#version` is the ONLY hand-edited version source. This script
 * derives the two files that must agree with it:
 *
 *   src/domain/cli-version.generated.ts   the pure domain constant
 *   plugin.json                           the Antigravity manifest
 *
 * Usage:
 *   node bin/sync-version.js                 sync the repo root
 *   node bin/sync-version.js --check         report drift, write nothing (exit 1)
 *   node bin/sync-version.js --root <dir>    operate on a fixture checkout
 *
 * Must never import `dist/`: it runs before and independently of any build.
 */
const fs = require('fs');
const path = require('path');

const GENERATED_RELPATH = 'src/domain/cli-version.generated.ts';
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const options = { check: false, root: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--check') options.check = true;
    else if (arg === '--root') {
      const value = argv[index + 1];
      if (!value) fail('--root requires a directory');
      options.root = value;
      index += 1;
    } else if (arg.startsWith('--root=')) options.root = arg.slice('--root='.length);
    else fail(`unknown argument: ${arg}`);
  }
  return options;
}

function renderGenerated(version) {
  return [
    '/**',
    ' * GENERATED FILE — do not edit by hand (issue #569).',
    ' *',
    " * Written by `bin/sync-version.js` from `package.json#version`, the repository's",
    ' * single hand-edited version source. `npm run build` regenerates it through the',
    ' * `prebuild` hook, and `node bin/sync-version.js --check` reports drift without',
    ' * writing. Edit `package.json`, never this file.',
    ' */',
    `export const CLI_VERSION = '${version}' as const;`,
    ''
  ].join('\n');
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const root = path.resolve(options.root || path.join(__dirname, '..'));
  const packagePath = path.join(root, 'package.json');
  const pluginPath = path.join(root, 'plugin.json');
  if (!fs.existsSync(packagePath)) fail(`package.json not found at ${packagePath}`);
  if (!fs.existsSync(pluginPath)) fail(`plugin.json not found at ${pluginPath}`);

  let pkg;
  let plugin;
  try {
    pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
    plugin = JSON.parse(fs.readFileSync(pluginPath, 'utf8'));
  } catch (err) {
    fail(`could not parse a manifest: ${err instanceof Error ? err.message : String(err)}`);
  }

  const version = String(pkg.version ?? '').trim();
  if (!SEMVER.test(version)) {
    fail(`package.json#version is not a semantic version: '${version}'`);
  }

  plugin.version = version;
  const targets = [
    { file: path.join(root, GENERATED_RELPATH), rel: GENERATED_RELPATH, desired: renderGenerated(version) },
    { file: pluginPath, rel: 'plugin.json', desired: `${JSON.stringify(plugin, null, 2)}\n` }
  ];

  const drifted = targets.filter((target) => {
    const current = fs.existsSync(target.file) ? fs.readFileSync(target.file, 'utf8') : null;
    return current !== target.desired;
  });

  if (options.check) {
    if (drifted.length === 0) {
      console.log(`version ${version}: in sync`);
      return;
    }
    for (const target of drifted) {
      console.error(`✗ ${target.rel} is out of sync with package.json#version ${version}`);
    }
    console.error(`version ${version}: ${drifted.length} file(s) out of sync`);
    process.exit(1);
  }

  for (const target of drifted) {
    fs.mkdirSync(path.dirname(target.file), { recursive: true });
    fs.writeFileSync(target.file, target.desired);
    console.log(`synced ${target.rel} -> ${version}`);
  }
  console.log(
    drifted.length === 0
      ? `version ${version}: in sync`
      : `version ${version}: ${drifted.length} file(s) updated`
  );
}

main();
