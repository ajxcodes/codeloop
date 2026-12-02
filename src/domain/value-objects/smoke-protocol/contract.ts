import { GateSmokeCoverageRefusalParams, GATE_COVERAGE_INGEST_REFILE, GATE_COVERAGE_FILING_REFILE, formatGateReportChannelCommand, GATE_COVERAGE_INGEST_TAIL, GATE_COVERAGE_FILING_TAIL } from '../../gate-verdicts';

// lazy: avoid module-load cycle with messages.ts
// eslint-disable-next-line @typescript-eslint/no-require-imports
const _msg = () => require('../../messages');

export function formatGateSmokeCoverageRefusal(
  params: GateSmokeCoverageRefusalParams
): string {
  const missing = Array.isArray(params.missing) ? params.missing : [];
  const renderedMissing = missing.map((id) => `\`${id}\``).join(', ');
  const clauses = [
    _msg().smokeClause('Unknown id(s)', params.unknown),
    _msg().smokeClause('Duplicate id(s)', params.duplicate),
    _msg().smokeClause('Skipped', params.skipped),
    _msg().smokeClause('Not passed', params.failed)
  ].join('');
  const ingest = params.channel === 'ingest';
  return _msg().MSG_GATE_SMOKE_COVERAGE_MISSING
    .replace('{reason}', () => _msg().smokeReasonClause(params))
    .replace('{missingCount}', String(missing.length))
    .replace('{declaredCount}', String(params.declaredCount))
    .replace('{missing}', () => renderedMissing)
    .replace('{clauses}', () => clauses)
    .replace('{refile}', ingest ? GATE_COVERAGE_INGEST_REFILE : GATE_COVERAGE_FILING_REFILE)
    .replace('{command}', formatGateReportChannelCommand(params.issue))
    .replace('{tail}', ingest ? GATE_COVERAGE_INGEST_TAIL : GATE_COVERAGE_FILING_TAIL);
}
