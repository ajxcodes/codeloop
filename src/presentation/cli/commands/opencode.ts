import { installOpenCodeIntegration } from '../../opencode-setup';
import { EXIT_CODE_SUCCESS, EXIT_CODE_FAILURE } from '../../../domain';
import type { CliCommandContext } from '../context';

export async function runOpencodeCommand(cliContext: CliCommandContext): Promise<number> {
  const { options } = cliContext;

  const subcmd = options.opencodeSubcommand || 'install';
  if (subcmd === 'install') {
    try {
      // #339 (item 4): this command WRITES two files (the skill asset and
      // the `/codeloop` command registration), so `--dry-run` must simulate
      // instead of refusing it as "read-only". The preview resolves both
      // target paths through the same helpers the real install uses and
      // writes nothing.
      if (options.dryRun) {
        const preview = installOpenCodeIntegration({ force: options.force, dryRun: true });
        console.log('\n[dry-run] OpenCode integration install simulated — nothing was written.');
        if (preview.configPath) {
          console.log(`[dry-run] Would write: ${preview.configPath}`);
        }
        console.log(`[dry-run] Would write: ${preview.installedPath}`);
        return EXIT_CODE_SUCCESS;
      }
      const res = installOpenCodeIntegration({ force: options.force });
      console.log('\n✓ OpenCode Integration Assets Installed:');
      console.log(`  Source   : ${res.sourcePath}`);
      console.log(`  Target   : ${res.installedPath}`);
      console.log(`  Mode     : ${res.isSymlink ? 'Symlink' : 'Copy'}`);
      console.log(`  Workspace: ${res.canonicalBaseDir} (${res.canonicalizationMethod})`);
      console.log(
        `  Command  : ${res.commandRegistered ? 'registered' : res.configPath ? 'already present' : 'not registered'} @ ${res.configPath ?? '(none)'}`
      );
      for (const warning of res.warnings) {
        console.log(`  ⚠️  ${warning}`);
      }
      if (res.degradedReason) {
        console.log(`  ⚠️  Install degraded: ${res.degradedReason}`);
      }
      console.log('');
      return EXIT_CODE_SUCCESS;
    } catch (err: unknown) {
      console.error(`✗ Failed to install OpenCode integration: ${err instanceof Error ? err.message : String(err)}`);
      return EXIT_CODE_FAILURE;
    }
  } else {
    console.error(`Unknown opencode subcommand "${subcmd}". Available: install`);
    return EXIT_CODE_FAILURE;
  }
}
