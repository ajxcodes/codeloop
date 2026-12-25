import { resolveCommandContext } from '../scope';
import {
  StateMachine,
  EXIT_CODE_FAILURE,
  EXIT_CODE_SUCCESS,
  LEASE_SUBCOMMAND_STATUS,
  LEASE_SUBCOMMANDS
} from '../../../domain';
import { LeaseHeartbeatUseCase, resolveLeaseConfig } from '../../../application';
import type { CliCommandContext } from '../context';

/** `codeloop lease status|heartbeat` (issue #606). */
export async function runLeaseCommand(cliContext: CliCommandContext): Promise<number> {
  const { options, stateRepo, issueValue, config, lifecycleWorkspaceDir } = cliContext;
  const subcommand = options.leaseSubcommand ?? LEASE_SUBCOMMAND_STATUS;
  if (!LEASE_SUBCOMMANDS.includes(subcommand)) {
    console.error(
      `✗ Unknown lease subcommand '${subcommand}'. Valid subcommands: ${LEASE_SUBCOMMANDS.join(', ')}.`
    );
    return EXIT_CODE_FAILURE;
  }

  try {
    const ctx = await resolveCommandContext(stateRepo, issueValue);
    if (subcommand === LEASE_SUBCOMMAND_STATUS) {
      const snapshot = ctx.snapshot;
      const sm = snapshot ? StateMachine.fromSnapshot(snapshot) : null;
      const lease = sm?.activeLease ?? null;
      const now = new Date().toISOString();
      const expired = lease !== null && lease.isExpired(now);
      const payload = {
        dryRun: false,
        activeLease: lease ? lease.toJSON() : null,
        expired,
        leaseAbandonCount: sm?.leaseAbandonCount ?? 0,
        currentStage: sm?.currentStage ?? null
      };
      if (options.json) {
        console.log(JSON.stringify(payload, null, 2));
        return EXIT_CODE_SUCCESS;
      }
      if (!lease) {
        console.log('No active stage lease.');
        return EXIT_CODE_SUCCESS;
      }
      console.log(
        `Stage lease     : ${lease.leaseId}${expired ? ' (EXPIRED)' : ''}`
      );
      console.log(`Stage / Role    : ${lease.stage} / ${lease.role}`);
      console.log(`Attempt         : ${lease.attempt}`);
      console.log(`Acquired At     : ${lease.acquiredAt}`);
      console.log(`Heartbeat At    : ${lease.heartbeatAt}`);
      console.log(`Expires At      : ${lease.expiresAt}`);
      console.log(`Abandon Count   : ${sm?.leaseAbandonCount ?? 0}`);
      return EXIT_CODE_SUCCESS;
    }

    const useCase = new LeaseHeartbeatUseCase(ctx.repo);
    const ttlSeconds = resolveLeaseConfig(config).leaseTtlSeconds;
    const result = await useCase.execute({
      issue: ctx.issue ?? issueValue ?? null,
      workspaceDir: lifecycleWorkspaceDir,
      ttlSeconds,
      dryRun: options.dryRun === true
    });
    const payload = {
      dryRun: options.dryRun === true,
      renewed: result.renewed,
      persisted: result.persisted,
      expired: result.expired,
      lease: result.lease,
      message: result.message
    };
    if (options.json) {
      console.log(JSON.stringify(payload, null, 2));
      return result.success ? EXIT_CODE_SUCCESS : EXIT_CODE_FAILURE;
    }
    if (!result.success) {
      console.error(`✗ ${result.message}`);
      return EXIT_CODE_FAILURE;
    }
    console.log(
      options.dryRun
        ? `[dry-run] ${result.message}`
        : `✓ ${result.message}`
    );
    if (options.dryRun) {
      console.log('[dry-run] Nothing was written.');
    }
    return EXIT_CODE_SUCCESS;
  } catch (err: unknown) {
    console.error(`✗ Lease command failed: ${err instanceof Error ? err.message : String(err)}`);
    return EXIT_CODE_FAILURE;
  }
}
