/**
 * CLI end-to-end tests for triage approval, feedback and prompts (issue #574,
 * TR-36 through TR-44).
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeSandbox } = require('../helpers/sandbox.ts');
const { runCliInSandbox } = require('../helpers/cli-harness.ts');
const { seedTask, readTaskCheckpoint, checkpointPath } = require('../helpers/state-seed.ts');
const { ResolveSubagentUseCase } = require('../../dist/application');
const {
  buildDefaultTriageSystemPrompt,
  TRIAGE_DISPOSITION_ACTIONS
} = require('../../dist/domain');

const ISSUE = 574;
const NOW = '2026-12-01T00:00:00.000Z';
const BASE_PATH = process.env.PATH ?? '';

const FAKE_GH = `#!/bin/sh
set -u
DIR="\${FAKE_GH_DIR:?}"
printf '%s\\n' "$*" >> "$DIR/calls.log"
if [ "\${1:-}" = "pr" ] && [ "\${2:-}" = "list" ]; then
  cat "$DIR/prs.json"
  exit 0
fi
if [ "\${1:-}" = "api" ]; then
  case "\${2:-}" in
    repos/*/issues/*/comments)
      case " $* " in
        *" --method POST "*|*" -X POST "*|*" -f "*) echo '{"id":999999}' ;;
        *) cat "$DIR/issue-comments.json" ;;
      esac
      ;;
    repos/*/pulls/*/reviews) cat "$DIR/reviews.json" ;;
    repos/*/pulls/*/comments)
      case " $* " in
        *" --method POST "*|*" -X POST "*|*" -f "*) echo '{"id":999998}' ;;
        *) cat "$DIR/pull-comments.json" ;;
      esac
      ;;
    graphql*) echo '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}' ;;
    *) echo '[]' ;;
  esac
  exit 0
fi
echo '[]'
`;

function makeTriageApprovalSandbox(options: { policy?: string; stage?: string; mode?: string; withPrComment?: boolean } = {}): any {
  const policy = options.policy ?? 'always';
  const stage = options.stage ?? 'TRIAGE';
  const mode = options.mode ?? 'standard';
  const withPrComment = options.withPrComment !== false;

  const sandbox = makeSandbox({
    prefix: 'codeloop-cli-triage-approval-',
    dirName: '',
    gitignore: false,
    seed: (dir: string) => {
      fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
      fs.mkdirSync(path.join(dir, '.home'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'gh-fixtures'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'bin', 'gh'), FAKE_GH, 'utf8');
      fs.chmodSync(path.join(dir, 'bin', 'gh'), 0o755);
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({
          name: 'triage-approval-fixture',
          repository: { type: 'git', url: 'git+https://github.com/owner/repo.git' }
        }),
        'utf8'
      );
    }
  });
  const dir = sandbox.dir;
  const fx = path.join(dir, 'gh-fixtures');
  fs.writeFileSync(
    path.join(fx, 'prs.json'),
    JSON.stringify([
      {
        number: 7,
        title: 'Task #574',
        body: 'Closes #574',
        state: 'OPEN',
        baseRefName: 'main',
        headRefName: 'task/574',
        headRefOid: 'abc123',
        url: 'https://example.invalid/pr/7',
        labels: []
      }
    ]),
    'utf8'
  );
  fs.writeFileSync(
    path.join(fx, 'issue-comments.json'),
    JSON.stringify(
      withPrComment
        ? [
            {
              id: 601,
              body: '[error] Null dereference in retry',
              user: { login: 'reviewer' },
              created_at: NOW
            }
          ]
        : []
    ),
    'utf8'
  );
  fs.writeFileSync(path.join(fx, 'reviews.json'), '[]', 'utf8');
  fs.writeFileSync(path.join(fx, 'pull-comments.json'), '[]', 'utf8');
  writeTriagePolicy(dir, policy);
  seedTask(dir, {
    issue: ISSUE,
    currentStage: stage,
    mode,
    baseBranch: 'main',
    createdAt: NOW,
    updatedAt: NOW,
    planDir: null,
    triagePayload: null,
    triageDisposition: null,
    pausedAtGate: null,
    pausedAtTimestamp: null,
    history: [{ stage, timestamp: NOW }]
  });
  return { sandbox, dir };
}

function writeTriagePolicy(dir: string, policy: string): void {
  fs.mkdirSync(path.join(dir, '.codeloop'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.codeloop', 'config.json'),
    JSON.stringify({ triage: { requireApproval: policy } }),
    'utf8'
  );
}

async function runTriageCli(dir: string, args: readonly string[], env: Record<string, string | undefined> = {}): Promise<any> {
  return runCliInSandbox(args, {
    dir,
    env: {
      PATH: `${path.join(dir, 'bin')}${path.delimiter}${BASE_PATH}`,
      HOME: path.join(dir, '.home'),
      GH_REPO: 'owner/repo',
      FAKE_GH_DIR: path.join(dir, 'gh-fixtures'),
      AGY_SUBAGENT: undefined,
      ...env
    }
  });
}

function jsonOf(run: any): any {
  return JSON.parse(run.stdout);
}

describe('CLI triage approval and operator feedback (issue #574)', () => {
  test('CLI standard mode requires propose then human approve and never lets a subagent approve', async () => {
    const { sandbox, dir } = makeTriageApprovalSandbox();
    try {
      const beforeDirect = fs.readFileSync(checkpointPath(dir, ISSUE), 'utf8');
      const directRun = await runTriageCli(dir, ['triage', 'completed', '--issue', String(ISSUE), '--json']);
      assert.strictEqual(directRun.code, 1);
      assert.strictEqual(jsonOf(directRun).success, false);
      assert.ok(jsonOf(directRun).message.includes('propose') && jsonOf(directRun).message.includes('approve'));
      assert.strictEqual(fs.readFileSync(checkpointPath(dir, ISSUE), 'utf8'), beforeDirect);

      const proposeRun = await runTriageCli(
        dir,
        ['triage', 'propose', '--action', 'plan', '--notes', 'Re-plan for retry', '--issue', String(ISSUE), '--json'],
        { AGY_SUBAGENT: '1' }
      );
      assert.strictEqual(proposeRun.code, 0);
      assert.strictEqual(readTaskCheckpoint(dir, ISSUE).currentStage, 'TRIAGE');
      assert.strictEqual(readTaskCheckpoint(dir, ISSUE).triageProposal.action, 'plan');

      const subApproveRun = await runTriageCli(
        dir,
        ['triage', 'approve', '--issue', String(ISSUE)],
        { AGY_SUBAGENT: '1' }
      );
      assert.strictEqual(subApproveRun.code, 1);
      assert.ok((subApproveRun.stdout + subApproveRun.stderr).includes('Subagents are not permitted'));

      const approveRun = await runTriageCli(dir, ['triage', 'approve', '--issue', String(ISSUE), '--json']);
      assert.strictEqual(approveRun.code, 0);
      assert.strictEqual(jsonOf(approveRun).targetStage, 'PLAN');
      const afterApprove = readTaskCheckpoint(dir, ISSUE);
      assert.strictEqual(afterApprove.currentStage, 'PLAN');
      assert.strictEqual('triageProposal' in afterApprove, false);
      assert.strictEqual(afterApprove.lastTriageApproval.approvedBy, 'human');

      const afterApproveBytes = fs.readFileSync(checkpointPath(dir, ISSUE), 'utf8');
      const secondApprove = await runTriageCli(dir, ['triage', 'approve', '--issue', String(ISSUE), '--json']);
      assert.strictEqual(secondApprove.code, 1);
      assert.strictEqual(fs.readFileSync(checkpointPath(dir, ISSUE), 'utf8'), afterApproveBytes);
    } finally {
      sandbox.cleanup();
    }
  });

  test('CLI next returns human_gate naming action and evidence while a proposal is pending', async () => {
    const { sandbox, dir } = makeTriageApprovalSandbox();
    try {
      const proposeRun = await runTriageCli(dir, [
        'triage',
        'propose',
        '--action',
        'plan',
        '--notes',
        'Re-plan around retry storm',
        '--issue',
        String(ISSUE),
        '--json'
      ]);
      assert.strictEqual(proposeRun.code, 0);

      const nextRun = await runTriageCli(dir, ['next', '--issue', String(ISSUE), '--json']);
      assert.strictEqual(nextRun.code, 0, nextRun.stderr);
      const payload = jsonOf(nextRun);
      const proposal: { evidenceKeys: string[] } = readTaskCheckpoint(dir, ISSUE).triageProposal;
      assert.strictEqual(payload.actionType, 'human_gate');
      assert.strictEqual(payload.actionable, false);
      assert.ok(payload.pause !== null);
      assert.ok(payload.invocationPayload == null);
      assert.deepStrictEqual(payload.pendingProposal, proposal);
      assert.ok(proposal.evidenceKeys.length > 0);
      const text = [payload.title, payload.description, payload.humanSummary].join('\n');
      assert.ok(proposal.evidenceKeys.every((key) => text.includes(key)));
      assert.ok(text.includes('plan'));
      assert.ok(text.includes('codeloop triage approve'));
    } finally {
      sandbox.cleanup();
    }
  });

  test('CLI status json always exposes pendingProposal and tolerates legacy and malformed fields', async () => {
    const { sandbox, dir } = makeTriageApprovalSandbox();
    try {
      const legacyRun = await runTriageCli(dir, ['status', '--issue', String(ISSUE), '--json']);
      assert.strictEqual(legacyRun.code, 0, legacyRun.stderr);
      const legacyPayload = jsonOf(legacyRun);
      assert.ok('pendingProposal' in legacyPayload);
      assert.strictEqual(legacyPayload.pendingProposal, null);

      const proposeRun = await runTriageCli(dir, [
        'triage',
        'propose',
        '--action',
        'completed',
        '--notes',
        'Ready to complete',
        '--issue',
        String(ISSUE),
        '--json'
      ]);
      assert.strictEqual(proposeRun.code, 0);
      const proposal = jsonOf(proposeRun).proposal;

      const pendingRun = await runTriageCli(dir, ['status', '--issue', String(ISSUE), '--json']);
      const pendingPayload = jsonOf(pendingRun);
      assert.deepStrictEqual(pendingPayload.pendingProposal, proposal);

      const approveRun = await runTriageCli(dir, ['triage', 'approve', '--issue', String(ISSUE), '--json']);
      assert.strictEqual(approveRun.code, 0);
      const clearedRun = await runTriageCli(dir, ['status', '--issue', String(ISSUE), '--json']);
      const clearedPayload = jsonOf(clearedRun);
      assert.ok('pendingProposal' in clearedPayload);
      assert.strictEqual(clearedPayload.pendingProposal, null);

      const taskFile = checkpointPath(dir, ISSUE);
      const raw = readTaskCheckpoint(dir, ISSUE);
      raw.triageProposal = { schemaVersion: 1, action: 'not-an-action', notes: '', evidenceKeys: 'bad', proposedAt: NOW };
      fs.writeFileSync(taskFile, JSON.stringify(raw, null, 2) + '\n', 'utf8');
      const malformedRun = await runTriageCli(dir, ['status', '--issue', String(ISSUE), '--json']);
      assert.strictEqual(malformedRun.code, 0, malformedRun.stderr);
      const malformedPayload = jsonOf(malformedRun);
      assert.ok('pendingProposal' in malformedPayload);
      assert.strictEqual(malformedPayload.pendingProposal, null);
    } finally {
      sandbox.cleanup();
    }
  });

  test('CLI feedback opens TRIAGE dedups identical text refuses other stages and creates no task', async () => {
    const { sandbox, dir } = makeTriageApprovalSandbox({ stage: 'COMPLETED' });
    try {
      const taskFile = checkpointPath(dir, ISSUE);
      const first = await runTriageCli(dir, [
        'triage',
        '--feedback',
        'Please handle retry storm',
        '--issue',
        String(ISSUE),
        '--json'
      ]);
      assert.strictEqual(first.code, 0);
      assert.strictEqual(jsonOf(first).stateUpdated, true);
      assert.strictEqual(readTaskCheckpoint(dir, ISSUE).currentStage, 'TRIAGE');

      const beforeReplay = fs.readFileSync(taskFile, 'utf8');
      const replay = await runTriageCli(dir, [
        'triage',
        '--feedback',
        '  please   HANDLE retry storm  ',
        '--issue',
        String(ISSUE),
        '--json'
      ]);
      assert.strictEqual(replay.code, 0);
      assert.strictEqual(jsonOf(replay).deduplicated, true);
      assert.strictEqual(jsonOf(replay).stateUpdated, false);
      assert.strictEqual(fs.readFileSync(taskFile, 'utf8'), beforeReplay);

      const staged = readTaskCheckpoint(dir, ISSUE);
      staged.currentStage = 'IMPLEMENT';
      fs.writeFileSync(taskFile, JSON.stringify(staged, null, 2) + '\n', 'utf8');
      // The ledger is authoritative once it exists; remove it so this legacy
      // cache-only fixture edit is what the next command loads.
      fs.rmSync(path.join(dir, '.agyloop', 'ledger'), { recursive: true, force: true });
      const beforeRefusal = fs.readFileSync(taskFile, 'utf8');
      const wrongStage = await runTriageCli(dir, [
        'triage',
        '--feedback',
        'Out of band scope change',
        '--issue',
        String(ISSUE),
        '--json'
      ]);
      assert.strictEqual(wrongStage.code, 1);
      assert.match(wrongStage.stdout + wrongStage.stderr, /plan deviation/i);
      assert.strictEqual(fs.readFileSync(taskFile, 'utf8'), beforeRefusal);
      assert.deepStrictEqual(fs.readdirSync(path.join(dir, '.agyloop', 'tasks')), ['574.json']);
    } finally {
      sandbox.cleanup();
    }
  });

  test('CLI feedback requires non-empty text and rejects conflicting actions without falling into list mode', async () => {
    const { sandbox, dir } = makeTriageApprovalSandbox({ stage: 'COMPLETED' });
    try {
      const taskFile = checkpointPath(dir, ISSUE);
      const before = fs.readFileSync(taskFile, 'utf8');

      const valueless = await runTriageCli(dir, ['triage', '--feedback', '--issue', String(ISSUE), '--json']);
      assert.strictEqual(valueless.code, 1);
      assert.strictEqual(jsonOf(valueless).success, false);

      const valuelessText = await runTriageCli(dir, ['triage', '--feedback']);
      assert.strictEqual(valuelessText.code, 1);
      assert.ok(!valuelessText.stdout.includes('Read-only list mode'));

      const conflict = await runTriageCli(dir, [
        'triage',
        '--feedback',
        'Note text',
        'completed',
        '--issue',
        String(ISSUE)
      ]);
      assert.strictEqual(conflict.code, 1);
      assert.ok(!conflict.stdout.includes('Read-only list mode'));

      const conflictMessage = await runTriageCli(dir, [
        'triage',
        '--feedback',
        'Note text',
        '-m',
        'dismissal notes',
        '--issue',
        String(ISSUE)
      ]);
      assert.strictEqual(conflictMessage.code, 1);

      const blank = await runTriageCli(dir, [
        'triage',
        '--feedback',
        '   ',
        '--issue',
        String(ISSUE),
        '--json'
      ]);
      assert.strictEqual(blank.code, 1);
      assert.strictEqual(fs.readFileSync(taskFile, 'utf8'), before);
    } finally {
      sandbox.cleanup();
    }
  });

  test('CLI subagent guard permits list and propose but blocks approve and feedback while allowing yolo direct route', async () => {
    const { sandbox, dir } = makeTriageApprovalSandbox();
    try {
      const listRun = await runTriageCli(dir, ['triage', '--issue', String(ISSUE)], { AGY_SUBAGENT: '1' });
      assert.strictEqual(listRun.code, 0);
      assert.ok(listRun.stdout.includes('Read-only list mode'));

      const proposeRun = await runTriageCli(
        dir,
        ['triage', 'propose', '--action', 'plan', '--issue', String(ISSUE)],
        { AGY_SUBAGENT: '1' }
      );
      assert.strictEqual(proposeRun.code, 0);

      const approveRun = await runTriageCli(dir, ['triage', 'approve', '--issue', String(ISSUE)], {
        AGY_SUBAGENT: '1'
      });
      assert.strictEqual(approveRun.code, 1);
      assert.ok((approveRun.stdout + approveRun.stderr).includes('Subagents are not permitted'));

      const feedbackRun = await runTriageCli(
        dir,
        ['triage', '--feedback', 'fabricated note', '--issue', String(ISSUE)],
        { AGY_SUBAGENT: '1' }
      );
      assert.strictEqual(feedbackRun.code, 1);
      assert.ok((feedbackRun.stdout + feedbackRun.stderr).includes('Subagents are not permitted'));

      const snap = readTaskCheckpoint(dir, ISSUE);
      snap.mode = 'yolo';
      delete snap.triageProposal;
      fs.writeFileSync(checkpointPath(dir, ISSUE), JSON.stringify(snap, null, 2), 'utf8');
      fs.rmSync(path.join(dir, '.agyloop', 'ledger'), { recursive: true, force: true });
      const yoloDirectRun = await runTriageCli(
        dir,
        ['triage', 'completed', '--issue', String(ISSUE)],
        { AGY_SUBAGENT: '1' }
      );
      assert.strictEqual(yoloDirectRun.code, 0);
      assert.strictEqual(readTaskCheckpoint(dir, ISSUE).lastTriageApproval.approvedBy, 'yolo');
    } finally {
      sandbox.cleanup();
    }
  });

  test('CLI dry runs for feedback propose approve and gated direct route mutate nothing and carry no fabricated timestamps', async () => {
    const { sandbox, dir } = makeTriageApprovalSandbox();
    try {
      const taskFile = checkpointPath(dir, ISSUE);
      const proposeSeed = await runTriageCli(dir, [
        'triage',
        'propose',
        '--action',
        'plan',
        '--notes',
        'Seed pending proposal',
        '--issue',
        String(ISSUE),
        '--json'
      ]);
      assert.strictEqual(proposeSeed.code, 0, proposeSeed.stderr);
      const before = fs.readFileSync(taskFile, 'utf8');

      const feedbackDry = await runTriageCli(dir, [
        'triage',
        '--feedback',
        'New operator note in dry run',
        '--issue',
        String(ISSUE),
        '--dry-run',
        '--json'
      ]);
      const proposeDry = await runTriageCli(dir, [
        'triage',
        'propose',
        '--action',
        'plan',
        '--notes',
        'Dry run proposal',
        '--issue',
        String(ISSUE),
        '--dry-run',
        '--json'
      ]);
      const approveDry = await runTriageCli(dir, [
        'triage',
        'approve',
        '--issue',
        String(ISSUE),
        '--dry-run',
        '--json'
      ]);
      const directDry = await runTriageCli(dir, [
        'triage',
        'completed',
        '--issue',
        String(ISSUE),
        '--dry-run',
        '--json'
      ]);

      const runs = [
        { run: feedbackDry, payload: jsonOf(feedbackDry) },
        { run: proposeDry, payload: jsonOf(proposeDry) },
        { run: approveDry, payload: jsonOf(approveDry) },
        { run: directDry, payload: jsonOf(directDry) }
      ];
      assert.strictEqual(feedbackDry.code, 0, feedbackDry.stderr);
      assert.strictEqual(proposeDry.code, 0, proposeDry.stderr);
      assert.strictEqual(approveDry.code, 0, approveDry.stderr);
      assert.strictEqual(directDry.code, 1);
      assert.ok(runs.every((run) => fs.readFileSync(taskFile, 'utf8') === before));
      assert.ok(runs.every((run) => !JSON.stringify(run.payload).includes('recordedAt')));
      assert.ok(runs.every((run) => run.payload.approvedProposal === null && run.payload.disposition === null));
      assert.ok(runs.every((run) => run.payload.proposal == null && run.payload.pendingProposal == null));
    } finally {
      sandbox.cleanup();
    }
  });

  test('triage prompts and system prompt name propose by default and direct routing under non-gated policy without subagent env markers', () => {
    const TRIAGE_DISPOSITION_ACTIONS: readonly string[] = require('../../dist/domain').TRIAGE_DISPOSITION_ACTIONS;
    const resolveSubagent = new ResolveSubagentUseCase({});
    const defaultPrompt = resolveSubagent.buildTriageTaskPrompt({ issueNumber: 203 });
    const yoloPrompt = resolveSubagent.buildTriageTaskPrompt({ issueNumber: 203, mode: 'yolo' });
    const neverPrompt = resolveSubagent.buildTriageTaskPrompt({
      issueNumber: 203,
      mode: 'standard',
      requireApproval: 'never'
    });
    const systemPrompt = buildDefaultTriageSystemPrompt();

    assert.ok(defaultPrompt.includes('codeloop triage propose --action <action> --issue 203'));
    assert.ok(yoloPrompt.includes('codeloop triage <action> --issue 203'));
    assert.ok(neverPrompt.includes('codeloop triage <action> --issue 203'));
    assert.strictEqual(defaultPrompt.includes('AGY_SUBAGENT'), false);
    assert.strictEqual(yoloPrompt.includes('AGY_SUBAGENT'), false);
    assert.strictEqual(systemPrompt.includes('AGY_SUBAGENT'), false);
    assert.ok(TRIAGE_DISPOSITION_ACTIONS.every((a) => systemPrompt.includes(a)));
    assert.ok(TRIAGE_DISPOSITION_ACTIONS.every((a: string) => defaultPrompt.includes(a)));
    assert.ok(defaultPrompt.includes('posts nothing') && defaultPrompt.includes('writes to GitHub'));
    assert.ok(systemPrompt.includes('codeloop triage approve'));
  });

  test('CLI help documents propose approve and feedback and scopes triage flags to triage', async () => {
    const { sandbox, dir } = makeTriageApprovalSandbox();
    try {
      const taskFile = checkpointPath(dir, ISSUE);
      const before = fs.readFileSync(taskFile, 'utf8');
      const statusWithFeedback = await runTriageCli(dir, [
        'status',
        '--issue',
        String(ISSUE),
        '--feedback',
        'hello'
      ]);
      assert.strictEqual(statusWithFeedback.code, 1);
      assert.ok(statusWithFeedback.stderr.includes('only supported by triage'));
      assert.strictEqual(fs.readFileSync(taskFile, 'utf8'), before);

      const nextWithAction = await runTriageCli(dir, ['next', '--issue', String(ISSUE), '--action', 'plan']);
      assert.strictEqual(nextWithAction.code, 1);

      const helpRun = await runTriageCli(dir, ['--help']);
      assert.strictEqual(helpRun.code, 0);
      const helpOut = helpRun.stdout;
      assert.ok(helpOut.includes('triage propose'));
      assert.ok(helpOut.includes('triage approve'));
      assert.ok(helpOut.includes('--feedback'));
      assert.ok(helpOut.includes('--action'));
      assert.ok(helpOut.includes('--notes'));
    } finally {
      sandbox.cleanup();
    }
  });
});
