# CodeLoop Invocation Payloads — Reference

Run `codeloop next --json` at any stage to inspect the next step and obtain the
exact JSON payload. The contract is always "run `codeloop next --json`"; the
samples below show the shape of the `invoke_subagent` payload.

## 1. Planning Subagent (`PLAN`)

```json
{
  "Subagents": [
    {
      "TypeName": "self",
      "Role": "CodeLoop Planner",
      "Model": "pro",
      "Workspace": "share",
      "Prompt": "Read issue context and codebase standards. Generate architectural plan and specifications in artifacts/plans/ with scoped write tools."
    }
  ]
}
```

## 2. Implementation Subagent (`IMPLEMENT`)

```json
{
  "Subagents": [
    {
      "TypeName": "self",
      "Role": "CodeLoop Implementer",
      "Model": "inherit",
      "Workspace": "share",
      "Prompt": "Execute code modifications strictly inside isolated worktree directory:\nCwd: .worktrees/<task-id>\nBranch: task/<task-id>-<slug>\n\nAdhere strictly to the approved plan in artifacts/plans/."
    }
  ]
}
```

## 3. Quality Gate Subagent (`QUALITY_GATE`)

```json
{
  "Subagents": [
    {
      "TypeName": "self",
      "Role": "CodeLoop Gatekeeper",
      "Model": "inherit",
      "Workspace": "share",
      "Prompt": "Execute verification quality gates strictly inside isolated worktree directory:\nCwd: .worktrees/<task-id>\n\nRun builds, typechecks, linters, and automated test suites."
    }
  ]
}
```

## 4. Reviewer Subagent (`REVIEW`)

```json
{
  "Subagents": [
    {
      "TypeName": "self",
      "Role": "CodeLoop Reviewer",
      "Model": "inherit",
      "Workspace": "share",
      "Prompt": "Inspect isolated worktree diff against base '<baseBranch>':\nCwd: .worktrees/<task-id>\n\nRun critique pre-commit diagnostics and verify Acceptance Criteria fulfillment."
    }
  ]
}
```
