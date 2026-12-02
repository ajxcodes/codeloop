# [Discovery] - [Bug] CI suite fails when the fixed test port is busy

**Issue:** #904
**Date:** 2026-09-27
**Author:** CodeLoop Planning Subagent (Read-Only)

---

## 1. Problem Statement & Symptoms

- **Observed Behavior:** The integration suite passes locally but fails on the shared runner roughly one build in five with `EADDRINUSE`. Re-running the same commit often turns the build green, which trains the team to ignore the red X.
- **Expected Behavior:** Each test process should bind an ephemeral port, so concurrent builds and leftover processes cannot collide.
- **Affected Components / Paths:** `tests/integration/http-server.test.ts` (the fixed port), `tests/helpers/server.ts` (the shared fixture), and the CI matrix that runs suites in parallel.

The failure is correlated with the matrix width: adding a third Node version doubled the failure rate. Single-job branches almost never fail, which is why the flake survived for months.

## 2. Root Cause Analysis (RCA)

- **Investigation Steps:** Grepped the test tree for numeric ports. Ran three copies of the integration suite concurrently. Captured `lsof` output at the moment of failure. Compared the port with the sibling suites' ports.
- **Identified Failure Mode:** Several suites share the literal port `4310`. When two suite processes overlap, the second bind fails before any assertion runs, so the reported failure points at setup rather than at the code under test. The helper never retries and never asks the OS for a free port.
- **Relevant Code References:** `tests/helpers/server.ts` (hard-coded `listen(4310)`), `tests/integration/http-server.test.ts` (does not pass a port).

The `lsof` capture shows the port owned by a sibling suite in the same build, not by a stray process from an earlier run. That distinction matters: the fix is isolation, not cleanup.

## 3. Reproduction Steps & Verification Protocol

- **Local Reproduction Command:** Launch three copies of the integration suite with `node --test` at the same time and observe `EADDRINUSE` in at least one of them.
- **Failing Test Target:** `tests/integration/http-server.test.ts` currently assumes the helper's port is free.

The regression test should start two server fixtures concurrently and assert that both report distinct bound ports. A second assertion should confirm the client uses the port the fixture reports, so the suite cannot pass by hard-coding one side of the connection.

## 4. Remediation Strategy

- **Recommended Fix Approach:** Bind with port `0` and read the assigned port from the server address, then hand that port to the client. Make the helper return the port instead of relying on a module constant.
- **Potential Regressions / Side Effects:** Some tests assert a literal URL that embeds the old port. Replace those with the returned base URL, and keep an explicit non-ephemeral option for the one test that must bind a known port.

Ephemeral binding also shortens local feedback: a developer no longer needs to hunt a hidden process when a previous run crashed. The CI matrix can widen without turning flakiness into policy.
