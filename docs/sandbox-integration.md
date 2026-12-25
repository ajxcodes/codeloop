# CodeLoop Ether Sandbox Provider Integration

CodeLoop is a **thin consumer** of the Ether CLI (`ajxcodes/ether >= 0.1.5`). Ether owns runtime/socket detection, MiniStack lifecycle, nested-service provisioning, Testcontainers recipes, and orphan cleanup. CodeLoop does not reimplement any of that substrate; it resolves the `ether` binary, consumes Ether's single-line JSON envelope, and delegates lifecycle operations to it.

The consumer contract is Ether's [`docs/codeloop-smoke-hooks.md`](https://github.com/ajxcodes/ether/blob/main/docs/codeloop-smoke-hooks.md).

## Binary resolution and configuration

Resolution precedence for the `ether` binary:

1. `sandbox.ether.etherBinary` in CodeLoop config (explicit override);
2. the `ETHER_BIN` environment variable;
3. the managed install path (`$XDG_DATA_HOME/codeloop/ether/bin/ether`, `~/.local/share/codeloop/ether/bin/ether`, `~/Library/Application Support/codeloop/ether/bin/ether`, or `%LOCALAPPDATA%/codeloop/ether/bin/ether`);
4. `ether` on `PATH`.

An explicit override that does not exist is terminal (there is no fallthrough to a different binary). CodeLoop runs `ether --version`, parses `ether X.Y.Z`, and requires `>= 0.1.5`. An older or unparseable binary is unsupported with an actionable warning.

Configuration lives under `sandbox.ether`:

```json
{
  "sandbox": {
    "ether": {
      "enabled": true,
      "required": false,
      "etherBinary": "/optional/path/to/ether",
      "minVersion": "0.1.5",
      "gateHook": true,
      "teardown": true,
      "cloudSignals": true
    }
  }
}
```

Absent Ether or an unavailable runtime is a non-fatal skip/warning by default. Set `sandbox.ether.required: true` only when pre-flight must fail closed (`ETHER_REQUIRED`).

## Managed install, status, and update

```bash
codeloop ether status [--json]
codeloop ether install [--dry-run] [--force]
codeloop ether update [--dry-run]
```

- `status` reports resolution source/path, installed version, required minimum, update status, and non-fatal `ether doctor` edition/runtime/socket/health/warnings. `--json` emits a single ANSI-free document `{ dryRun: false, resolution, versionInfo, doctor, warnings }`.
- `install`/`update` pin `>= 0.1.5`, require a matching release asset and SHA-256 checksum asset (such as `SHA256SUMS`), and refuse on a missing or mismatched checksum before writing anything. `--dry-run` performs metadata/resolution only and writes nothing.
- When release assets are unavailable (the current `v0.1.5` release publishes none), install returns actionable guidance naming `ETHER_SOURCE_DIR`, `ETHER_BUILD_FROM_SOURCE=1`, and `cargo build --release --manifest-path <dir>/Cargo.toml`, plus the `sandbox.ether.etherBinary`/`ETHER_BIN` overrides. CodeLoop never suggests `curl | bash`. An explicit local source-build fallback is supported via `ETHER_BUILD_FROM_SOURCE=1` and `ETHER_SOURCE_DIR=<path-to-ether-repo>`.

## Pre-flight `doctor` integration

Pre-flight runs `ether --json doctor` in the verified workspace when Ether is resolved and supported, and attaches a non-fatal `sandbox` summary to the pre-flight result:

- `status: "ok"` with edition, runtime engine/status, socket path, rootless, arch, os, and warnings;
- `status: "degraded"` with the stable Ether `error.code` and `error.message` on a non-`ok` envelope;
- `status: "skipped"` when disabled, absent, or unsupported (unless `sandbox.ether.required` is true).

`codeloop ether status` is the full diagnostics surface; lifecycle commands additively print non-fatal doctor warnings when present.

## Quality-gate hook

When `sandbox.ether.enabled` and `sandbox.ether.gateHook` are true and the project is eligible (`.ether.toml` exists, or cloud workload signals such as `docker-compose.y*ml`, `compose.y*ml`, `*.tf`, `serverless.yml`, `template.yaml`, `samconfig.toml`, or `cdk.json` are detected), the in-process quality gate:

1. runs `ether --json --worktree <task-id> up` before gate commands;
2. parses the single-line envelope and, on `ok: false`, fails the gate cleanly with a synthetic `ether-sandbox` report naming `error.code` and `error.message` (no blind retry, no gate commands run);
3. merges **every** `data.env` binding returned by `up --json` (core AWS plus nested service bindings such as `DATABASE_URL`, `REDIS_URL`, `MEMCACHED_SERVERS`, etc.) into every gate command and the frozen Manual Smoke Test Protocol environment. No ports, endpoints, sandbox/container/network names, or service bindings are hardcoded; all values come from Ether's JSON envelope;
4. always tears down in a `finally` block: `ether --json --worktree <task-id> down` followed by sandbox-scoped `ether --json prune --sandbox <sandbox-id>` when the sandbox id is known. A gate teardown never runs `prune --all`; if the sandbox id is unknown, `down` runs and a warning is recorded;
5. records additive, redacted sandbox evidence (provider/runtime/edition, sandbox id, endpoint/port, warnings, env-binding count — never binding values or full Ether JSON, plus teardown counters) in the gate result, the gate summary report, `GATE_REPORT_JSON`, and the summary log `Ether Sandbox` metric line.

For dispatched gates (`codeloop next`), `buildGateHookGuidance` adds an `### Ether Sandbox Hook` prompt section describing the same up/envelope/env/trap-teardown/evidence contract.

## Worktree and sandbox scoping

CodeLoop passes `--worktree <task-id>` to `up`, `down`, `status`, and `prune` so Ether uses the same worktree/task scope. Use one unique sandbox name per worktree/job so parallel runs do not collide. Cleanup is always sandbox-scoped during gate teardown; only emergency abort may fall back to `prune --all` when no sandbox id can be discovered.

## Emergency abort delegation and `--dry-run`

`codeloop abort` delegates orphan cleanup to Ether after process/worktree teardown:

- real abort first performs a read-only `status` to discover the current sandbox id and uses `prune --sandbox <id>` when found, otherwise `prune --all`;
- the result and output report `removed_sandboxes`, `removed_networks`, and per-service `removed_*` resource counters; the summary audit records those counters in `teardownMetrics`;
- the legacy Docker/Podman `codeloop-sandbox-*` sweep remains only as a fallback when Ether is unavailable/skipped;
- `codeloop abort --dry-run` plans the Ether prune command and performs **no** mutating Ether `down`/`prune` command.

## Envelope and error handling

Ether stdout must be exactly one JSON line with `{ ok, command, sandbox_id, timestamp, data, error }`. Empty, non-JSON, or multi-line output is rejected as a transport error (`empty_output`, `invalid_envelope`, `ether_unavailable`, `ether_unsupported_version`, `ether_timeout`). An `ok: false` envelope always carries a stable `error.code` and `error.message`; CodeLoop surfaces both verbatim.

## Verification

Unit tests use in-memory fake Ether CLI adapters and require no live cloud credentials. An opt-in live smoke check is skipped unless explicitly enabled with `CODELOOP_ETHER_LIVE=1` and an installed Ether >= 0.1.5.
