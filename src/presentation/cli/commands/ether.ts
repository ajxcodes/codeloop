import { EXIT_CODE_SUCCESS, EXIT_CODE_FAILURE, ETHER_SUBCOMMAND_STATUS, ETHER_SUBCOMMAND_INSTALL, ETHER_SUBCOMMAND_UPDATE } from '../../../domain';
import type { CliCommandContext } from '../context';

export async function runEtherCommand(cliContext: CliCommandContext): Promise<number> {
  const { options, etherSandboxService, lifecycleWorkspaceDir, config } = cliContext;
  const sub = options.etherSubcommand || 'status';

  switch (sub) {
    case ETHER_SUBCOMMAND_STATUS: {
      const status = await etherSandboxService.getStatus({
        workspaceDir: lifecycleWorkspaceDir,
        config
      });
      if (options.json) {
        console.log(
          JSON.stringify(
            {
              dryRun: false,
              resolution: status.resolution,
              versionInfo: status.versionInfo,
              doctor: status.doctor,
              warnings: status.warnings
            },
            null,
            2
          )
        );
        return EXIT_CODE_SUCCESS;
      }

      console.log('\n=== CodeLoop: Ether Sandbox Provider Status ===');
      console.log(`Resolution Source : ${status.resolution.source}`);
      console.log(`Resolved Path     : ${status.resolution.path || 'Not found'}`);
      console.log(
        `Installed Version : ${
          status.resolution.version ? `v${status.resolution.version}` : 'Not installed'
        }`
      );
      console.log(`Required Minimum  : >= v${status.resolution.minVersion}`);
      console.log(
        `Supported         : ${status.resolution.supported ? 'YES ✓' : 'NO ⚠️'}`
      );
      console.log(
        `Latest Version    : ${
          status.versionInfo.latestVersion
            ? `v${status.versionInfo.latestVersion}`
            : 'Unknown (offline or pending)'
        }`
      );
      if (status.versionInfo.lastCheckedAt) {
        console.log(
          `Last Checked At   : ${new Date(status.versionInfo.lastCheckedAt).toLocaleString()}`
        );
      }
      console.log(
        `Update Available  : ${status.versionInfo.isOutdated ? 'YES ⚠️' : 'NO ✓'}`
      );
      if (status.doctor) {
        console.log(`Doctor Health     : ${status.doctor.status.toUpperCase()}`);
        console.log(`Edition           : ${status.doctor.edition ?? 'unknown'}`);
        console.log(`Runtime Engine    : ${status.doctor.runtimeEngine ?? 'unknown'}`);
        console.log(`Runtime Version   : ${status.doctor.runtimeVersion ?? 'unknown'}`);
        console.log(`Socket Path       : ${status.doctor.socketPath ?? 'unknown'}`);
        console.log(
          `Runtime Rootless  : ${
            status.doctor.rootless === null ? 'unknown' : status.doctor.rootless ? 'yes' : 'no'
          }`
        );
        console.log(`Platform          : ${status.doctor.os ?? 'unknown'}/${status.doctor.arch ?? 'unknown'}`);
        for (const warning of status.doctor.warnings) {
          console.log(`⚠ Doctor Warning  : ${warning}`);
        }
        if (status.doctor.errorCode) {
          console.log(
            `✗ Doctor Error    : ${status.doctor.errorCode}: ${status.doctor.errorMessage ?? ''}`
          );
        }
      }
      for (const warning of status.warnings) {
        if (!status.doctor?.warnings.includes(warning)) {
          console.log(`⚠ Warning         : ${warning}`);
        }
      }
      if (!status.resolution.available) {
        console.log('\n⚠️  Ether CLI is not installed or its configured path is missing.');
        console.log('   Run `codeloop ether install` to install Ether >= 0.1.5.\n');
      } else if (!status.resolution.supported) {
        console.log('\n⚠️  Ether does not satisfy the required version.');
        console.log('   Run `codeloop ether update`.\n');
      } else if (status.versionInfo.isOutdated) {
        console.log('\n💡 A newer Ether release is available.');
        console.log('   Run `codeloop ether update` to upgrade.\n');
      } else {
        console.log('\n✓ Ether CLI is resolved and supported.\n');
      }
      return EXIT_CODE_SUCCESS;
    }

    case ETHER_SUBCOMMAND_INSTALL: {
      console.log(
        options.dryRun
          ? '\n📥 Simulating Ether CLI installation...'
          : '\n📥 Installing Ether CLI...'
      );
      const result = await etherSandboxService.install({
        force: options.force,
        dryRun: options.dryRun
      });
      if (result.success) {
        if (options.dryRun) {
          console.log(
            `[dry-run] Would install ether ${
              result.version ? `v${result.version}` : '(latest >= 0.1.5)'
            } to:`
          );
          console.log(`  ${result.targetPath ?? '(managed path unavailable)'}`);
          console.log('  Nothing was downloaded or written.\n');
          return EXIT_CODE_SUCCESS;
        }
        console.log(
          `✓ Successfully installed ether ${result.version ? `v${result.version}` : ''} to:`
        );
        console.log(`  ${result.targetPath ?? '(managed path unavailable)'}\n`);
        return EXIT_CODE_SUCCESS;
      }
      console.error(`✗ Installation failed: ${result.error || 'Unknown error'}\n`);
      return EXIT_CODE_FAILURE;
    }

    case ETHER_SUBCOMMAND_UPDATE: {
      console.log(
        options.dryRun ? '\n🔄 Simulating Ether CLI update...' : '\n🔄 Updating Ether CLI...'
      );
      const result = await etherSandboxService.update({
        dryRun: options.dryRun
      });
      if (result.success) {
        if (options.dryRun) {
          console.log(
            `[dry-run] Would update ether to ${
              result.version ? `v${result.version}` : '(latest >= 0.1.5)'
            } at:`
          );
          console.log(`  ${result.targetPath ?? '(managed path unavailable)'}`);
          console.log('  Nothing was downloaded or written.\n');
          return EXIT_CODE_SUCCESS;
        }
        console.log(
          `✓ Successfully updated ether to ${
            result.version ? `v${result.version}` : 'the latest release'
          } at:`
        );
        console.log(`  ${result.targetPath ?? '(managed path unavailable)'}\n`);
        return EXIT_CODE_SUCCESS;
      }
      console.error(`✗ Update failed: ${result.error || 'Unknown error'}\n`);
      return EXIT_CODE_FAILURE;
    }

    default: {
      console.error(
        `Error: Unknown ether subcommand "${sub}". Available: status, install, update.\n`
      );
      return EXIT_CODE_FAILURE;
    }
  }
}
