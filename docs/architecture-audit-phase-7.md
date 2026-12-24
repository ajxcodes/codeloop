# Architecture Audit — Phase 7 (Post-Dogfooding)

**Issue:** #615  
**Date:** 2026-12-24  
**Scope:** local repository evidence; external adoption (swarm, Ether) is
recorded as contract-only because those repositories are out of scope for this
change.

## 1. Method

The audit reviewed the CodeLoop source tree, the shipped skill specification,
the event-ledger producers, the hexagonal port/adapter contracts, and the
`codeloop init` target-repo path after dogfooding across `agyloop`, `portfolio`,
`carpark-monorepo` and the Ether sandbox. Each candidate below carries an
explicit `PRUNE` or `KEEP` verdict with local evidence.

## 2. Decision register

| ID | Candidate | Verdict | Decision & evidence |
|---|---|---|---|
| AUDIT-1 | `isPlainObject` local copies in `src/domain/value-objects/{ci-watch,phase-definition,runner-routing,triage-entry,triage-evidence,triage-proposal}.ts` | PRUNE | Delete the local copies; import the single strict helper from `src/domain/value-objects/markdown.ts`. Pinned by `tests/architecture/maintenance-surface.test.ts` (TR-615.3). |
| AUDIT-2 | `errorMessage` local copies in `src/application/migrate-issue.ts`, `src/application/phase/phase-validation.ts`, `src/infrastructure/file-plan-generator.ts` | PRUNE | One exported helper in `src/domain/errors.ts`, imported from `../domain`. Pinned by `tests/architecture/maintenance-surface.test.ts` (TR-615.4). |
| AUDIT-3 | `bin/ledger-append.js` mirroring `src/infrastructure/file-event-ledger.ts` + `src/domain/value-objects/ledger-event.ts` | KEEP | Deliberate standalone writer: the stale-build refusal path runs before `dist/` is loaded and without git. Lockstep is pinned by the shared conformance fixture `tests/fixtures/event-envelope/conformance.json` and `tests/architecture/event-envelope-conformance.test.ts`. |
| AUDIT-4 | `skills/codeloop/SKILL.md` per-stage and CLI prose | PRUNE | Per-stage, CLI and invocation-payload detail moves to `skills/codeloop/references/{lifecycle-stages,cli-reference,invocation-payloads}.md`; `SKILL.md` keeps the contract, guardrails and CLI cheatsheet under the 24,000-byte ceiling. Pinned by `tests/architecture/skill-guardrails.test.ts` and the existing documentation-contract suites. |
| AUDIT-5 | `integrations/opencode/codeloop-skill.md` | KEEP | Separate OpenCode installer asset resolved by `OPENCODE_SKILL_ASSET_RELATIVE_PATH` and consumed by `opencode-setup.ts`; kept intact so SK/TA/DOC contracts stay green. |
| AUDIT-6 | Event envelope across CodeLoop, swarm and Ether (#G1=124) | KEEP | One schema-v1 envelope: TypeScript `FileEventLedger` and standalone `bin/ledger-append.js` are pinned to the shared conformance fixture, and `docs/event-ledger.md` §8 names the producer register (CodeLoop TS, standalone writer, swarm, Ether) and fixture path for external adoption. |
| AUDIT-7 | `EventLedgerPort` contract coverage (`src/ports/event-ledger.ts`) | PRUNE | Close the conformance gap: add canonical `tests/helpers/fakes/event-ledger.ts` (`FakeEventLedger implements EventLedgerPort`) covering every required member and register it in `tests/architecture/fake-port-conformance.test.ts`. |
| AUDIT-8 | `codeloop init` target-repo parity | KEEP | Behaviour is correct; add integration proof (`tests/integration/init-target-repo-parity.test.ts`) that an initialised external repo resolves the same effective defaults as `DEFAULT_CONFIG` and runs `codeloop config` without repo-local assets. |
| AUDIT-9 | #604 token ledger vs fleet governor overlap | KEEP | No overlap: the #604 token ledger is per-task stage telemetry plus a per-task circuit breaker persisted in the checkpoint; the fleet governor is a cross-repo scheduler that may read `codeloop status --json` read-only. No shared state or new API in #615. |
| AUDIT-10 | #605 runner failover vs CodeDeck (`ajxcodes/projects#19`) | KEEP | Separation confirmed: #605 failover is engine-side quota/budget resilience emitting audit-only `FAILOVER` events and additive `Route` metadata; CodeDeck (`ajxcodes/projects#19`) is the host-side consumer of `next --json`. |

## 3. Duplication evidence

- `isPlainObject`: six local definitions (four already strict, one in
  `runner-routing.ts` non-strict, plus the exported helper in `markdown.ts`).
  Pruned to one strict implementation.
- `errorMessage`: three local definitions with identical semantics. Pruned to
  `src/domain/errors.ts`; the local `const errorMessage` inside
  `src/infrastructure/cli-github-gateway.ts` is a local variable, not a helper
  definition, and is untouched.
- `bin/ledger-append.js`: intentionally mirrors the domain envelope and
  infrastructure adapter so the launcher can append a `REFUSED` event before
  `dist/` loads. Kept and pinned to the shared fixture.

## 4. Hexagonal port/adapter audit

`EventLedgerPort` was the newest port without a canonical conformance fake.
`tests/helpers/fakes/event-ledger.ts` now implements every required member
(`getLedgerPath`, `readAll`, `append`, `verify`, `deriveSnapshot`,
`seedFromSnapshot`, `ensureSeeded`, `readHeadAnchor`), is exported from
`tests/helpers/fakes/index.ts`, and is registered in the
`fake-port-conformance` mapping. The hexagonal boundary, module-split and
single-definition architecture suites remain green.

## 5. `codeloop init` target-repo parity

An external git repository initialised with `codeloop init --yes --workspace
<ws>` writes `.codeloop/config.json`, merges with the same effective defaults
as `DEFAULT_CONFIG` for `runner`, `opencode`, `models`, `options`,
`circuitBreakers`, `triage` and `ci`, runs `codeloop config` printing the
`Subagent Model Routing Table`, and creates neither `.agyloop` nor `artifacts/`.
No production divergence was found; the integration test pins the contract.

## 6. Event envelope adoption

`docs/event-ledger.md` §8 now carries the producer register for the TypeScript
`FileEventLedger`, the standalone `bin/ledger-append.js`, swarm, and Ether
(#121/#116). All emit the §1 envelope and the shared executable conformance
contract is `tests/fixtures/event-envelope/conformance.json`.

## 7. Overlap checks

- **#604 token ledger vs fleet governor:** non-overlapping; the fleet governor
  may read `codeloop status --json` read-only, while #604 owns per-task stage
  telemetry and its per-task circuit breaker in the checkpoint.
- **#605 failover vs CodeDeck (`ajxcodes/projects#19`):** non-overlapping;
  #605 failover is engine-side resilience emitting audit-only `FAILOVER`
  events, while CodeDeck is the host-side consumer of `next --json`.

## 8. Out-of-scope follow-ups

- External swarm and Ether repository edits and `ajxcodes/projects#124` adoption.
- Fleet governor implementation and CodeDeck consumer changes.
