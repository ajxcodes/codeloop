/**
 * codeloop - VcsGatewayFactory
 *
 * Selects the platform adapter from configuration or runtime environment,
 * defaulting to the GitHub adapter for backwards compatibility.
 */

import { CliGitHubGateway } from './cli-github-gateway';
import { CliTeaGateway } from './cli-tea-gateway';
import { FORGE_GITEA } from '../domain';
import type { CodeLoopConfig, VcsPlatformGateway } from '../ports';

export interface VcsGatewayFactoryOptions {
  readonly config?: Pick<CodeLoopConfig, 'git'> | CodeLoopConfig;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
}

export class VcsGatewayFactory {
  public static create(options: VcsGatewayFactoryOptions = {}): VcsPlatformGateway {
    const env = options.env ?? process.env;
    const override = (env.CODELOOP_VCS_PLATFORM || '').trim().toLowerCase();
    const forge = override || (options.config?.git?.forge || '').trim().toLowerCase();
    if (forge === FORGE_GITEA || forge === 'tea' || forge === 'gt') {
      return new CliTeaGateway();
    }
    return new CliGitHubGateway();
  }
}
