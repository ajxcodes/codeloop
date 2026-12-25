# Clean Room Mode (`--clean-room`)

`--clean-room` is a per-task input-restriction policy for reimplementation work.
It records what an agent may read and which reference paths it must not read,
and it carries that policy to every dispatched lifecycle role.

## Usage

```
codeloop plan --issue <n> \
  --clean-room \
  --clean-room-allow specs/spec.md \
  --clean-room-allow 'screenshots/*.png' \
  --clean-room-forbid 'reference-src/**'

codeloop implement --issue <n> --clean-room \
  --clean-room-allow specs/spec.md \
  --clean-room-forbid 'reference-src/**'

codeloop yolo --issue <n> --clean-room \
  --clean-room-allow specs/spec.md \
  --clean-room-forbid 'reference-src/**'
```

The flags are accepted only by task-executing commands: `plan`, `implement`,
`yolo`, and the default continuous run. They are refused on every other
command. `--clean-room` requires at least one `--clean-room-allow` and at least
one `--clean-room-forbid` entry; both list flags are repeatable and accept
`--flag <value>` or `--flag=<value>`. A missing or empty list value is refused
loudly, never silently dropped.

## Persistence and payloads

The policy is recorded on the task checkpoint (`.agyloop/tasks/<issue>.json`)
under `cleanRoom`:

```json
{
  "enabled": true,
  "allowedInputs": ["specs/spec.md", "screenshots/*.png"],
  "forbiddenPaths": ["reference-src/**"]
}
```

It is also carried in the hash-chained event ledger via the `CONTEXT` event's
`payload.snapshot.cleanRoom`. The planner, implementer, gate, and reviewer task
prompts all include a **Clean Room Input Policy (CLEAN_ROOM)** section naming
the allowed inputs, the forbidden paths, and the limits of the mode. The
reviewer prompt additionally names the violation marker format.

## Reviewer enforcement

The reviewer checks the diff and file-access evidence for forbidden-path access
and reports each violation with:

```
CLEAN_ROOM_VIOLATION: <forbidden-path> | <evidence>
```

When a task has a clean-room policy, `codeloop review` parses those markers,
forces `REVIEW_STATUS: CHANGES_REQUESTED` even if the reviewer filed
`APPROVED`, records the violations in the review history and `review --json`,
and appends one audit-only `CLEAN_ROOM_VIOLATION` event per violation to the
ledger. Without an active policy, marker lines are ignored.

## A policy, not an OS sandbox

**This is a policy, not an OS sandbox.** CodeLoop does not enforce filesystem
permissions, intercept tool calls, or block reads. The clean-room mode cannot
prevent an agent from reading a forbidden path; detection is limited to the
reviewer's diff and file-access-evidence inspection plus the explicit
`CLEAN_ROOM_VIOLATION` marker (self-reporting). For hard isolation, use OS
permissions, containers, or a separate checkout that does not contain the
reference tree.
