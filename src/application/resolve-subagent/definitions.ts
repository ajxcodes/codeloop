import { ROLE_PLANNER, ROLE_TITLE_PLANNER, ROLE_DESC_PLANNER, TIER_PRO, PLANNER_TOOLS, ROLE_DISCOVERY, ROLE_TITLE_DISCOVERY, ROLE_DESC_DISCOVERY, ROLE_IMPLEMENTER, ROLE_TITLE_IMPLEMENTER, ROLE_DESC_IMPLEMENTER, TIER_INHERIT, IMPLEMENTER_TOOLS, ROLE_GATE, ROLE_TITLE_GATE, ROLE_DESC_GATE, TIER_FLASH_LITE, GATE_TOOLS, ROLE_REVIEWER, ROLE_TITLE_REVIEWER, ROLE_DESC_REVIEWER, TIER_FLASH, REVIEWER_TOOLS, ROLE_TRIAGE, ROLE_TITLE_TRIAGE, ROLE_DESC_TRIAGE, TRIAGE_TOOLS, DIFF_EXCLUDED_PATHSPECS, DIFF_EXCLUDED_PATTERNS, DIFF_EXCLUDE_ARGS, MAX_INLINE_DIFF_LINES, ANTI_INCEPTION_GUARDRAIL } from '../../domain';

export const PLANNER_SUBAGENT_DEF = Object.freeze({
  name: ROLE_PLANNER,
  role: ROLE_TITLE_PLANNER,
  description: ROLE_DESC_PLANNER,
  defaultTier: TIER_PRO,
  tools: PLANNER_TOOLS,
  capabilities: Object.freeze({
    enable_write_tools: true,
    enable_subagent_tools: false,
    enable_mcp_tools: true
  })
});

export const DISCOVERY_SUBAGENT_DEF = Object.freeze({
  name: ROLE_DISCOVERY,
  role: ROLE_TITLE_DISCOVERY,
  description: ROLE_DESC_DISCOVERY,
  defaultTier: TIER_PRO,
  tools: PLANNER_TOOLS,
  capabilities: Object.freeze({
    enable_write_tools: true,
    enable_subagent_tools: false,
    enable_mcp_tools: true
  })
});

export const IMPLEMENTER_SUBAGENT_DEF = Object.freeze({
  name: ROLE_IMPLEMENTER,
  role: ROLE_TITLE_IMPLEMENTER,
  description: ROLE_DESC_IMPLEMENTER,
  defaultTier: TIER_INHERIT,
  tools: IMPLEMENTER_TOOLS,
  capabilities: Object.freeze({
    enable_write_tools: true,
    enable_subagent_tools: false,
    enable_mcp_tools: false
  })
});

export const GATE_SUBAGENT_DEF = Object.freeze({
  name: ROLE_GATE,
  role: ROLE_TITLE_GATE,
  description: ROLE_DESC_GATE,
  defaultTier: TIER_FLASH_LITE,
  tools: GATE_TOOLS,
  capabilities: Object.freeze({
    enable_write_tools: false,
    enable_subagent_tools: false,
    enable_mcp_tools: false
  })
});

export const REVIEWER_SUBAGENT_DEF = Object.freeze({
  name: ROLE_REVIEWER,
  role: ROLE_TITLE_REVIEWER,
  description: ROLE_DESC_REVIEWER,
  defaultTier: TIER_FLASH,
  tools: REVIEWER_TOOLS,
  capabilities: Object.freeze({
    enable_write_tools: false,
    enable_subagent_tools: false,
    enable_mcp_tools: false
  })
});

export const TRIAGE_SUBAGENT_DEF = Object.freeze({
  name: ROLE_TRIAGE,
  role: ROLE_TITLE_TRIAGE,
  description: ROLE_DESC_TRIAGE,
  defaultTier: TIER_FLASH,
  tools: TRIAGE_TOOLS,
  capabilities: Object.freeze({
    enable_write_tools: false,
    enable_subagent_tools: false,
    enable_mcp_tools: false
  })
});

export {
  DIFF_EXCLUDED_PATHSPECS,
  DIFF_EXCLUDED_PATTERNS,
  DIFF_EXCLUDE_ARGS,
  MAX_INLINE_DIFF_LINES,
  ANTI_INCEPTION_GUARDRAIL
};
