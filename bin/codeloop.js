#!/usr/bin/env node

/**
 * codeloop - Multi-Subagent Development Lifecycle Orchestrator CLI
 *
 * Thin launcher delegating directly to the compiled presentation dispatcher.
 */
const path = require('path');
const {
  NOTICE_STALE_DIST,
  STATIC_USAGE,
  checkStaleDist,
  evaluateStaleDist
} = require('./stale-dist');

const baseDir = path.join(__dirname, '..');

// Issue #466: a stale build on the release path is a REFUSAL, decided BEFORE
// `dist/` is required — the compiled CLI is exactly what must not run.
const staleDist = evaluateStaleDist(process.argv.slice(2), baseDir, {
  isMain: require.main === module
});

if (staleDist.refuse) {
  // 1 === EXIT_CODE_FAILURE (domain). That constant lives in dist/, and
  // importing it here would load the stale build this guard exists to stop.
  console.error(staleDist.message);
  // Issue #595: log the stale-build refusal as a REFUSED ledger event,
  // best-effort — the refusal still exits 1 even if logging fails. The
  // standalone writer never requires dist/ and never shells out to git.
  try {
    const rawArgs = process.argv.slice(2);
    const flagValue = (flag) => {
      for (let i = 0; i < rawArgs.length; i++) {
        if (rawArgs[i] === flag && i + 1 < rawArgs.length && !rawArgs[i + 1].startsWith('-')) {
          return rawArgs[i + 1];
        }
        if (rawArgs[i].startsWith(flag + '=')) {
          return rawArgs[i].slice(flag.length + 1);
        }
      }
      return null;
    };
    const workspaceValue = flagValue('--workspace') || flagValue('--workspace-dir');
    const workspaceDir = workspaceValue ? path.resolve(workspaceValue) : process.cwd();
    const issueRaw = flagValue('--issue');
    let issue = null;
    if (issueRaw && /^#?\d+$/.test(issueRaw)) {
      issue = Number(issueRaw.replace(/^#/, ''));
    } else {
      for (const arg of rawArgs) {
        if (arg === '--') break;
        if (/^#?\d+$/.test(arg)) {
          issue = Number(arg.replace(/^#/, ''));
          break;
        }
      }
    }
    const { appendRefusedEvent } = require('./ledger-append');
    appendRefusedEvent({
      workspaceDir,
      issue,
      argv: rawArgs,
      subject: staleDist.refusalSubject,
      message: staleDist.message
    });
  } catch (_err) {
    // Logging must never mask or replace the refusal exit code.
  }
  process.exit(1);
}

// Read-only commands and --help/--version keep the notice (AC3).
if (staleDist.stale) {
  console.warn(NOTICE_STALE_DIST);
}

// Issue #474 AC2: with no build at all, help/version print a static block
// instead of a raw MODULE_NOT_FOUND from the required below. Another refusal
// (every non-help invocation) already exited above.
if (staleDist.buildRequired && require.main === module && staleDist.helpOrVersion) {
  console.log(STATIC_USAGE);
  process.exit(0);
}

const { main, parseArguments, runCli } = require('../dist/presentation/cli');

if (require.main === module) {
  main().catch((err) => {
    console.error('Fatal:', err);
    process.exit(1);
  });
}

module.exports = { main, parseArguments, runCli, checkStaleDist };
