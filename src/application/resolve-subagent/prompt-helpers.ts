import { shellQuote, CRITIQUE_JS_EXTENSION, NODE_RUNTIME_BINARY, CRITIQUE_FLAG_JSON, CRITIQUE_FLAG_COMMIT, CRITIQUE_PROVENANCE_SUFFIX, SmokeProtocol, HEADING_MANUAL_SMOKE_TEST_PROTOCOL, NOTE_IMPLEMENTER_SMOKE_OWNERSHIP } from '../../domain';
import { buildChangeSetDigestCommand } from '../delivered-change-set';

/**
 * Renders the Tier 1 command for a RESOLVED critique binary (issue #314).
 *
 * The installer ships a `critique.js` that the gateway runs through `node`;
 * a native binary runs directly. The path is single-quoted because macOS
 * user-data paths contain spaces (`~/Library/Application Support/...`).
 *
 * No `PATH` export: the path is absolute, and `~/.local/bin` is not where the
 * installer writes.
 *
 * Issue #445 (AC1): the command now runs FROM the reviewed worktree and carries
 * the reviewed base as `--commit <base>`. Without either, critique fell back to
 * `git diff HEAD` / `git diff origin/main...HEAD` in whatever cwd the reviewer
 * happened to have, so the #439 round reviewed a 416-file collector instead of
 * the 7-file change. `--commit` is `git diff <base>` (two-dot), the same
 * measurement `resolveDeliveredChangeSet` uses; `--base` would be
 * `git diff <base>...HEAD`, which is EMPTY at REVIEW time because HEAD is the
 * base until the commit gate.
 *
 * The provenance sidecar (`<report>.provenance.json`) is published BEFORE the
 * report, so a report on disk always carries the base/HEAD it was produced
 * from; a stale sidecar is cleared with the stale report.
 *
 * Issue #452: the sidecar also names the change set as CONTENT (a worktree tree
 * hash). HEAD does not move during REVIEW, so refs alone let an edit made after
 * Tier 1 ran still certify; the digest closes that. A digest that cannot be
 * computed publishes NO report (fail closed).
 */
export function formatCritiqueTierOneCommand(
  binaryPath: string,
  reportPath: string | null | undefined,
  reviewCwd: string,
  baseRef: string
): string {
  const quoted = shellQuote(binaryPath);
  const command =
    (binaryPath.endsWith(CRITIQUE_JS_EXTENSION)
      ? `${NODE_RUNTIME_BINARY} ${quoted} ${CRITIQUE_FLAG_JSON}`
      : `${quoted} ${CRITIQUE_FLAG_JSON}`) + ` ${CRITIQUE_FLAG_COMMIT} ${shellQuote(baseRef)}`;
  const quotedCwd = shellQuote(reviewCwd);
  const quotedBase = shellQuote(baseRef);
  // Issue #445: an unresolvable base is a LOUD failure. Falling back to
  // critique's own default is exactly the wrong-diff defect this closes.
  const resolveBase =
    `git rev-parse --verify --quiet ${quotedBase}^{commit} >/dev/null || ` +
    `{ echo ${shellQuote(`reviewed base ${baseRef} does not resolve here; no report written`)} >&2; exit 1; }; `;
  const enterCwd =
    `cd ${quotedCwd} || ` +
    `{ echo ${shellQuote(`review cwd ${reviewCwd} is unavailable; no report written`)} >&2; exit 1; }; `;
  if (!reportPath) return `${enterCwd}${resolveBase}${command}`;

  // Issue #400 (D2): stage into a sibling temp file and publish only on
  // success, because a POSIX pipeline reports `tee`'s exit status: a crashing
  // critique still exited 0 and left an empty or truncated evidence file that
  // a reviewer could name on a `CRITIQUE_REPORT:` line.
  //
  // The subshell is load-bearing: `exit` then ends this command, never a
  // reviewer's interactive shell. The staging file lives in the SAME directory
  // as the report, so the final `mv` is atomic, and `cat` preserves the Tier 1
  // read that #397 added (the reviewer still reconciles both tiers). `dirname`
  // is used rather than splitting the path in JS: the evidence path is absolute
  // and may be Windows- or POSIX-shaped, and the shell that runs it is the same
  // shell the reviewer already uses.
  //
  // Issue #405 (D2): clear the DESTINATION before critique runs. The report path
  // is per-issue and stable across review rounds, so a crashed round would
  // otherwise leave the previous round's evidence at the exact path a reviewer
  // names. This is deliberately destructive: if a successful critique's publish
  // then fails, the old report is already gone — stale evidence must not survive
  // a failed round (issue #405, D3 covers the staging cleanup). The same
  // rationale clears the stale SIDECAR (issue #445): a previous round's
  // provenance must never be read beside a new report.
  const quotedReport = shellQuote(reportPath);
  const provenanceReport = shellQuote(`${reportPath}${CRITIQUE_PROVENANCE_SUFFIX}`);
  // JSON-escape the ref for the printf format string, then shell-quote it. The
  // escapes are built with `split`/`join` rather than a double-quote regex: the
  // G1 shell-injection guard bans that idiom repository-wide.
  const jsonBase = shellQuote(baseRef.split('\\').join('\\\\').split('"').join('\\"'));
  const stagingPath = `"$(dirname ${quotedReport})/.critique-report.$$.tmp"`;
  const provenanceStaging = `"$(dirname ${quotedReport})/.critique-provenance.$$.tmp"`;
  const digestCommand = buildChangeSetDigestCommand();
  return (
    `mkdir -p "$(dirname ${quotedReport})" && ( ` +
    `tmp=${stagingPath}; prov=${provenanceStaging}; ` +
    `rm -f ${quotedReport} ${provenanceReport}; ` +
    enterCwd +
    resolveBase +
    `${command} > "$tmp"; code=$?; ` +
    `if [ "$code" -ne 0 ]; then rm -f "$tmp"; echo "critique failed (exit $code); no report written" >&2; exit $code; fi; ` +
    `if [ ! -s "$tmp" ]; then rm -f "$tmp"; echo "critique exited 0 but wrote no evidence; no report written" >&2; exit 1; fi; ` +
    `head_sha=$(git rev-parse HEAD) || { rm -f "$tmp"; echo ${shellQuote(`cannot read HEAD in ${reviewCwd}; no report written`)} >&2; exit 1; }; ` +
    `change_set_digest=$({ ${digestCommand}; }) || ` +
    `{ rm -f "$tmp" "$prov"; echo "cannot read the reviewed change set; no report written" >&2; exit 1; }; ` +
    `printf '{"baseRef":"%s","headCommit":"%s","changeSetDigest":"%s"}\\n' ${jsonBase} "$head_sha" "$change_set_digest" > "$prov" || ` +
    `{ rm -f "$tmp" "$prov"; echo "cannot stage provenance; no report written" >&2; exit 1; }; ` +
    `if ! mv "$prov" ${provenanceReport}; then rm -f "$tmp" "$prov" ${provenanceReport}; echo "publish failed; no report written" >&2; exit 1; fi; ` +
    `if ! mv "$tmp" ${quotedReport}; then rm -f "$tmp" ${provenanceReport}; echo "publish failed; no report written" >&2; exit 1; fi; ` +
    `cat ${quotedReport} )`
  );
}

/**
 * A command that prints ONE untracked path's full content (issue #356).
 *
 * Files use `git diff --no-index`, which renders the whole body as additions and
 * exits 1 ("differences found") — the prompt says so, hence `|| true`.
 *
 * A path ending in `/` is a directory `git status --porcelain` COLLAPSED (every
 * file in it is untracked). `git diff --no-index /dev/null <dir>` fails with
 * "Could not access '<dir>/null'", so directories are expanded with
 * `git ls-files --others --exclude-standard` and printed file by file.
 *
 * The `\\n` inside the printf is load-bearing: a literal newline in the template
 * would break the one-line command.
 */
export function formatUntrackedContentCommand(path: string): string {
  const quoted = shellQuote(path);
  if (path.endsWith('/')) {
    return `git ls-files --others --exclude-standard -- ${quoted} | while IFS= read -r f; do printf '\\n===== %s =====\\n' "$f"; cat -- "$f"; done`;
  }
  return `git diff --no-index -- /dev/null ${quoted} || true`;
}

/** Trimmed, de-duplicated, order-preserving; anything that is not a path is dropped. */
export function normalizeUntrackedFiles(files: readonly string[] | null | undefined): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const file of files ?? []) {
    if (typeof file !== 'string') continue;
    const trimmed = file.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

/**
 * Renders the implementer's frozen-protocol section (issue #388, was #386).
 *
 * The IMPLEMENT directive used to supply the plan path and "run the automated
 * test suite" but never the protocol, so an implementer could claim it ran one
 * that the gate then failed. The checks are copied VERBATIM, with their plan
 * line, and an unrunnable protocol states that the gate owns it.
 */
export function formatImplementerSmokeSection(protocol: SmokeProtocol): string {
  if (!protocol.declared) {
    return (
      `### ${HEADING_MANUAL_SMOKE_TEST_PROTOCOL}\n` +
      `${NOTE_IMPLEMENTER_SMOKE_OWNERSHIP}\n` +
      'Do not invent checks, and never run a state-mutating `codeloop` command against the workspace root.\n\n'
    );
  }

  let text = `### ${HEADING_MANUAL_SMOKE_TEST_PROTOCOL} (frozen at dispatch)\n`;

  if (protocol.checks.length === 0) {
    text += 'No executable check was extracted from the approved plan.\n';
  } else {
    for (const check of protocol.checks) {
      const title = check.label.toLowerCase().startsWith(`check ${check.index}`)
        ? check.label
        : `Check ${check.index} — ${check.label}`;
      text += `#### ${title} (plan line ${check.planLine})\n`;
      text += `\`\`\`bash\n${check.body}\n\`\`\`\n\n`;
    }
  }

  if (protocol.executable) {
    text +=
      "Run each check exactly as written, in order, from the worktree root, with the worktree's own `codeloop` build. " +
      'Never edit the plan or a check; report a failure by check label and plan line. ' +
      'A check creates its own sandbox; never point a state-mutating check at the workspace root. ' +
      `${NOTE_IMPLEMENTER_SMOKE_OWNERSHIP} The prohibition is against inventing a check or asserting a result the gate must certify, not against executing the checks above.\n\n`;
    return text;
  }

  text +=
    'This protocol is NOT executable as written, so do not run a check you cannot complete. ' +
    `${NOTE_IMPLEMENTER_SMOKE_OWNERSHIP} ` +
    'The prohibition is against inventing or asserting a result the gate must certify; report the defect instead.\n';
  for (const finding of protocol.findings) {
    text += `- Rule \`${finding.rule}\`, check "${finding.label}" at plan line ${finding.line}: ${finding.excerpt}\n`;
  }
  text += 'Report the defect by check label and plan line; do not edit the frozen check.\n\n';
  return text;
}
