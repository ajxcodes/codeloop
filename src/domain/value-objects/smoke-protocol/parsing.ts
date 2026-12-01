import { SmokeProtocol } from './smoke-protocol';
import { SmokeCheck, SmokeFinding } from './types';
import { SHELL_FENCE_LANGUAGES, FENCE_PREFIX, NUMBERED_LABEL, BOLD_LABEL, PLACEHOLDER_BULLET } from './patterns';
import { collectFindings, stripNumbering, collectFixtureFindings } from './static-findings';
import { collectMissingParentFindings } from './parent-lint';
import { collectSandboxCwdFindings } from './sandbox-cwd';
import { SMOKE_RULE_NO_EXECUTABLE_CHECK } from './constants';
import { detectHeading as detectHeadingImpl, isCommentLine as isCommentLineImpl } from '../markdown';
import { isSmokeSectionHeading } from '../smoke-heading';

export function parseSmokeProtocol(markdown: string): SmokeProtocol {
  const lines = (markdown ?? '').split('\n');
  const checks: SmokeCheck[] = [];
  const findings: SmokeFinding[] = [];

  let headingLine = 0;
  let sectionLevel = 0;
  let inSection = false;
  let label = '';
  let fenceLanguage: string | null = null;
  let fenceStartLine = 0;
  let fenceLabel = '';
  let fenceBody: string[] = [];
  // A section only declares a protocol when it carries prose or a fence. The
  // generated scaffold holds nothing but `- **Check 1:**`, which is a
  // placeholder, not a broken protocol — see PLACEHOLDER_BULLET.
  let sawFence = false;
  let sawContent = false;

  const finishFence = (): void => {
    if (fenceLanguage === null) return;
    if (!SHELL_FENCE_LANGUAGES.has(fenceLanguage)) {
      fenceLanguage = null;
      fenceBody = [];
      return;
    }

    const index = checks.length + 1;
    const checkLabel = fenceLabel || `Check ${index}`;
    const body = fenceBody.join('\n');
    checks.push({ index, label: checkLabel, body, planLine: fenceStartLine });
    collectFindings(index, checkLabel, fenceStartLine, fenceBody, findings);

    fenceLanguage = null;
    fenceBody = [];
  };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const trimmed = line.trim();

    if (fenceLanguage !== null) {
      if (trimmed.startsWith(FENCE_PREFIX)) {
        finishFence();
      } else {
        fenceBody.push(line);
      }
      continue;
    }

    const heading = detectHeadingImpl(line);

    if (!inSection) {
      if (heading && isSmokeSectionHeading(heading)) {
        inSection = true;
        headingLine = index + 1;
        sectionLevel = heading.level;
      }
      continue;
    }

    if (heading) {
      if (heading.level <= sectionLevel) break;
      label = stripNumbering(heading.title);
      continue;
    }

    if (trimmed.startsWith(FENCE_PREFIX)) {
      sawFence = true;
      fenceLanguage = trimmed.slice(FENCE_PREFIX.length).trim().toLowerCase();
      fenceStartLine = index + 1;
      fenceLabel = label;
      fenceBody = [];
      continue;
    }

    const numbered = NUMBERED_LABEL.exec(line);
    if (numbered) {
      label = stripNumbering(numbered[1]);
      if (numbered[1].trim().length > 0) sawContent = true;
      continue;
    }
    const bold = BOLD_LABEL.exec(line);
    if (bold) {
      label = bold[1].trim();
      continue;
    }

    if (!isCommentLineImpl(line) && !PLACEHOLDER_BULLET.test(line)) {
      sawContent = true;
    }
  }

  // A section that never closed its last fence still describes a check.
  finishFence();

  // Issue #388: a write whose parent no earlier statement creates dies before
  // any product code runs. Accumulated across checks in protocol order.
  collectMissingParentFindings(checks, findings);

  // Issue #413: a check whose own fixture makes its assertion impossible is
  // refused before the plan digest is pinned, not when the gate runs it.
  collectFixtureFindings(checks, findings);

  // Issue #440: a check that names a recognised sandbox but never enters it
  // runs the CLI against the LIVE checkpoint. Accumulated across checks in
  // protocol order because `toScript()` executes ONE shell.
  collectSandboxCwdFindings(checks, findings);

  // `no-executable-check` is reserved for a section that DECLARES a protocol
  // (prose or a fence) but offers nothing runnable. A placeholder-only
  // section — the generated scaffold — is NOT DECLARED: failing it would make
  // the documented `codeloop yolo` fast path (which never dispatches the
  // PLANNER) unable to reach COMMIT.
  if (inSection && checks.length === 0 && (sawFence || sawContent)) {
    findings.push({
      rule: SMOKE_RULE_NO_EXECUTABLE_CHECK,
      checkIndex: 0,
      label: 'Manual Smoke Test Protocol',
      line: headingLine,
      excerpt: 'Manual Smoke Test Protocol'
    });
  }

  const declared = inSection && (checks.length > 0 || sawFence || sawContent);
  return SmokeProtocol.create(declared, headingLine, checks, findings);
}
