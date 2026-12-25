import type { ResolvedRunnerRoute } from '../../domain';

export interface InvocationRouteFields {
  readonly Route?: readonly { readonly Runner: string; readonly Model: string }[];
}

/** Additive invocation metadata: only present when routing resolved for the role. */
export function routePayloadFields(subagent: {
  readonly runnerRoute?: ResolvedRunnerRoute;
}): InvocationRouteFields {
  if (!subagent.runnerRoute) {
    return {};
  }
  return {
    Route: subagent.runnerRoute.hops.map((hop) => ({
      Runner: hop.runner,
      Model: hop.model
    }))
  };
}
