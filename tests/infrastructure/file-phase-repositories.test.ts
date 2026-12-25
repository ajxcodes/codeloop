const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  FilePhaseDefinitionRepository,
  FilePhaseCheckpointRepository
} = require('../../dist/infrastructure');
const {
  PhaseDefinition,
  PhaseCheckpoint,
  PhaseOrchestrationError,
  StateStorageError,
  MSG_STATE_MUTATION_FORBIDDEN_SMOKE_TEST
} = require('../../dist/domain');
const { makePhaseDefinition } = require('../helpers/phase-fixtures.ts');

function tempDir(prefix = 'phase-store-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function validDefinition(id = 'phase-593') {
  const raw = makePhaseDefinition();
  raw.id = id;
  return raw;
}

describe('FilePhaseDefinitionRepository', () => {
  test('PH-STORE-4 loads definitions by id and path with actionable missing or malformed errors', () => {
    const dir = tempDir();
    try {
      const raw = validDefinition('loaded-by-id');
      fs.mkdirSync(path.join(dir, '.codeloop', 'phases'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.codeloop', 'phases', 'loaded-by-id.json'), JSON.stringify(raw));
      fs.writeFileSync(path.join(dir, 'relative.json'), JSON.stringify(raw));
      fs.writeFileSync(path.join(dir, 'broken.json'), '{not json');
      const repo = new FilePhaseDefinitionRepository();

      const byId = repo.load({ argument: 'loaded-by-id', workspaceDir: dir });
      assert.strictEqual(byId.phaseIdHint, 'loaded-by-id');
      assert.ok(byId.path.endsWith(path.join('.codeloop', 'phases', 'loaded-by-id.json')));
      assert.doesNotThrow(() => PhaseDefinition.parse(byId.raw));

      const byRel = repo.load({ argument: 'relative.json', workspaceDir: dir });
      assert.ok(byRel.path.endsWith('relative.json'));
      const byAbs = repo.load({ argument: path.join(dir, 'relative.json'), workspaceDir: dir });
      assert.strictEqual(byAbs.path, path.join(dir, 'relative.json'));

      assert.throws(
        () => repo.load({ argument: 'missing-definition', workspaceDir: dir }),
        (err: any) =>
          err instanceof PhaseOrchestrationError &&
          err.code === 'definition_missing' &&
          err.message.includes('missing-definition')
      );
      assert.throws(
        () => repo.load({ argument: 'broken.json', workspaceDir: dir }),
        (err: any) =>
          err instanceof PhaseOrchestrationError &&
          err.code === 'malformed_definition' &&
          err.message.includes('broken.json')
      );
      assert.throws(
        () => repo.load({ argument: '..', workspaceDir: dir }),
        (err: any) => err instanceof PhaseOrchestrationError && err.code === 'malformed_definition'
      );

      // The shipped generic example parses through the domain parser.
      const root = path.resolve(__dirname, '..', '..');
      const example = repo.load({
        argument: path.join(root, 'examples', 'phases', 'example.json'),
        workspaceDir: dir
      });
      assert.doesNotThrow(() => PhaseDefinition.parse(example.raw));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('FilePhaseCheckpointRepository', () => {
  test('PH-STORE-1 saves phase checkpoint atomically and reloads after repository restart', () => {
    const dir = tempDir();
    try {
      const repo = new FilePhaseCheckpointRepository({ workspaceDir: dir });
      const def = PhaseDefinition.parse(validDefinition());
      const cp = PhaseCheckpoint.initial(def, '.codeloop/phases/phase-593.json', '2026-12-23T00:00:00.000Z')
        .withStep('MERGE', 0, '2026-12-23T00:01:00.000Z');
      repo.save(cp);
      const filePath = repo.getCheckpointPath('phase-593');
      assert.ok(fs.existsSync(filePath));
      const content = fs.readFileSync(filePath, 'utf8');
      assert.ok(content.endsWith('\n'));
      const parsed = JSON.parse(content);
      assert.strictEqual(parsed.currentStep, 'MERGE');
      const leftovers = fs.readdirSync(path.dirname(filePath)).filter((name: string) => name.endsWith('.tmp'));
      assert.deepStrictEqual(leftovers, []);

      const fresh = new FilePhaseCheckpointRepository({ workspaceDir: dir });
      const loaded = fresh.load('phase-593');
      assert.ok(loaded);
      assert.strictEqual(loaded!.currentStep, 'MERGE');
      assert.strictEqual(loaded!.currentIssueIndex, 0);

      fresh.save(loaded!.withStep('SYNC', 0, '2026-12-23T00:02:00.000Z'));
      assert.strictEqual(new FilePhaseCheckpointRepository({ workspaceDir: dir }).load('phase-593')!.currentStep, 'SYNC');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('PH-STORE-2 keys checkpoint paths by workspace hash and phase id without collisions', () => {
    const dirA = tempDir();
    const dirB = tempDir();
    try {
      const repoA = new FilePhaseCheckpointRepository({ workspaceDir: dirA });
      const repoB = new FilePhaseCheckpointRepository({ workspaceDir: dirB });
      const hashA = crypto.createHash('sha256').update(fs.realpathSync(dirA)).digest('hex').slice(0, 12);
      const hashB = crypto.createHash('sha256').update(fs.realpathSync(dirB)).digest('hex').slice(0, 12);
      assert.notStrictEqual(hashA, hashB);
      const pathA1 = repoA.getCheckpointPath('phase-a');
      const pathA2 = repoA.getCheckpointPath('phase-b');
      const pathB1 = repoB.getCheckpointPath('phase-a');
      assert.strictEqual(path.basename(pathA1), `${hashA}-phase-a.json`);
      assert.strictEqual(path.basename(pathA2), `${hashA}-phase-b.json`);
      assert.strictEqual(path.basename(pathB1), `${hashB}-phase-a.json`);
      assert.notStrictEqual(pathA1, pathA2);
      assert.notStrictEqual(pathA1, pathB1);

      for (const bad of ['../escape', 'bad/slash', 'Bad-ID', '']) {
        assert.throws(
          () => repoA.getCheckpointPath(bad),
          (err: any) => err instanceof PhaseOrchestrationError
        );
      }

      const def = PhaseDefinition.parse(validDefinition('phase-a'));
      const cp = PhaseCheckpoint.initial(def, '.codeloop/phases/phase-a.json');
      repoA.save(cp);
      repoB.save(cp);
      repoA.save(cp);
      repoA.reset('phase-a');
      assert.strictEqual(repoA.load('phase-a'), null);
      assert.ok(repoB.load('phase-a'));
    } finally {
      fs.rmSync(dirA, { recursive: true, force: true });
      fs.rmSync(dirB, { recursive: true, force: true });
    }
  });

  test('PH-STORE-3 refuses corrupt checkpoint JSON and leaves existing file intact on failed validation', () => {
    const dir = tempDir();
    try {
      const repo = new FilePhaseCheckpointRepository({ workspaceDir: dir });
      const filePath = repo.getCheckpointPath('phase-593');
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, '{"schemaVersion":');
      assert.throws(
        () => repo.load('phase-593'),
        (err: any) =>
          err instanceof PhaseOrchestrationError &&
          err.code === 'corrupt_state' &&
          err.message.includes(filePath) &&
          err.message.includes('codeloop phase reset phase-593')
      );
      const corruptBytes = fs.readFileSync(filePath, 'utf8');
      assert.strictEqual(corruptBytes, '{"schemaVersion":');

      // A schema-invalid save must not replace prior bytes.
      const good = PhaseCheckpoint.initial(
        PhaseDefinition.parse(validDefinition()),
        '.codeloop/phases/phase-593.json'
      );
      repo.save(good);
      const goodBytes = fs.readFileSync(filePath);
      const invalid: any = Object.create(PhaseCheckpoint.prototype);
      Object.defineProperty(invalid, 'phaseId', { value: 'phase-593' });
      Object.defineProperty(invalid, 'toJSON', {
        value: () => ({ schemaVersion: 1, phaseId: 'phase-593' })
      });
      assert.throws(
        () => repo.save(invalid),
        (err: any) => err instanceof PhaseOrchestrationError && err.code === 'corrupt_state'
      );
      assert.deepStrictEqual(fs.readFileSync(filePath), goodBytes);

      // reset is the explicit recovery even for corrupt state.
      fs.writeFileSync(filePath, '{"broken":');
      assert.strictEqual(repo.reset('phase-593'), true);
      assert.strictEqual(fs.existsSync(filePath), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('PH-STORE-5 phase checkpoint writes honor the smoke isolation guard', () => {
    const fakeHome = tempDir('phase-home-');
    const outside = tempDir('phase-outside-');
    const sandbox = path.join(fakeHome, '.cache', 'codeloop', 'smoke-593');
    fs.mkdirSync(sandbox, { recursive: true });
    const keys = ['NODE_ENV', 'NODE_TEST_CONTEXT', 'HOME', 'AGYLOOP_SMOKE'];
    const previous = new Map<string, string | undefined>();
    const prevCwd = process.cwd();
    const setEnv = (env: Record<string, string | undefined>): void => {
      for (const key of keys) {
        if (!previous.has(key)) previous.set(key, process.env[key]);
        delete process.env[key];
      }
      for (const [key, value] of Object.entries(env)) {
        if (value !== undefined) process.env[key] = value;
      }
    };
    const restore = (): void => {
      process.chdir(prevCwd);
      for (const [key, value] of previous.entries()) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    };
    try {
      const def = PhaseDefinition.parse(validDefinition());
      const cp = PhaseCheckpoint.initial(def, '.codeloop/phases/phase-593.json');

      // Inside a recognized sandbox: permitted.
      setEnv({ HOME: fakeHome, NODE_ENV: 'production' });
      process.chdir(sandbox);
      const sandboxRepo = new FilePhaseCheckpointRepository({ workspaceDir: sandbox });
      assert.doesNotThrow(() => sandboxRepo.save(cp));
      assert.strictEqual(sandboxRepo.reset('phase-593'), true);

      // Sandbox cwd reaching outside the sandbox: refused.
      const outsideRepo = new FilePhaseCheckpointRepository({ workspaceDir: outside });
      assert.throws(
        () => outsideRepo.save(cp),
        (err: any) =>
          err instanceof StateStorageError &&
          err.message === MSG_STATE_MUTATION_FORBIDDEN_SMOKE_TEST
      );

      // AGYLOOP_SMOKE=1 outside every sandbox: refused.
      setEnv({ HOME: fakeHome, NODE_ENV: 'production', AGYLOOP_SMOKE: '1' });
      process.chdir(outside);
      const gateRepo = new FilePhaseCheckpointRepository({ workspaceDir: outside });
      assert.throws(
        () => gateRepo.save(cp),
        (err: any) =>
          err instanceof StateStorageError &&
          err.message === MSG_STATE_MUTATION_FORBIDDEN_SMOKE_TEST
      );
    } finally {
      restore();
      fs.rmSync(fakeHome, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
