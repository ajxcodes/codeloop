# [Discovery] - [Bug] Session refresh drops the rotated token

**Issue:** #901
**Date:** 2026-09-14
**Author:** CodeLoop Planning Subagent (Read-Only)

---

## 1. Problem Statement & Symptoms

- **Observed Behavior:** After a successful refresh the client keeps the OLD access token for the remainder of the request, so the very next call returns 401 even though the refresh endpoint reported success. Operators see a burst of `401 Unauthorized` lines immediately after every rotation.
- **Expected Behavior:** The refresh path should persist the rotated token pair before the next request uses it, so a rotation is invisible to the caller.
- **Affected Components / Paths:** `src/infrastructure/auth/token-store.ts` (writes the pair), `src/application/refresh-session.ts` (orchestrates the rotation), and `src/infrastructure/http/client.ts` (reads the current token per request).

The failure is intermittent in development but reliable in staging because staging rotates on every request while development caches for an hour. The symptom started when the retry layer was introduced; before that a refresh happened inline and the store was updated synchronously.

## 2. Root Cause Analysis (RCA)

- **Investigation Steps:** Reproduced with a two-request sequence against staging. Instrumented the token store with a log line at every write. Traced the refresh use case and the HTTP client's token lookup. Compared the timestamps of the refresh response and the 401.
- **Identified Failure Mode:** The refresh use case awaits the rotation but discards the returned pair; the token store still holds the pre-rotation value. The retry then reads the store, sends the stale value, and the server rejects it. The store write exists but is only reachable from the login path.
- **Relevant Code References:** `src/application/refresh-session.ts` (the discarded return value), `src/infrastructure/auth/token-store.ts` (`savePair` has no caller on the refresh path).

The instrumented log confirms the ordering: refresh success at `t+0ms`, store read at `t+4ms` returning the old token, 401 at `t+9ms`. No error is raised between the success and the read, so the rotation itself is not failing.

## 3. Reproduction Steps & Verification Protocol

- **Local Reproduction Command:** Start the stub auth server, call the refresh endpoint, then immediately request a protected resource with the client's cached token. The second call returns 401 with the pre-rotation token echoed in the failure log.
- **Failing Test Target:** `tests/application/refresh-session.test.ts` currently asserts only that the refresh response is successful; it never asserts that the store was updated.

A regression test should refresh, then read the store directly and assert the rotated pair. A second test should drive the HTTP client through a refresh and assert the next request carries the new value rather than the old one, so a future refactor cannot reintroduce the discard.

## 4. Remediation Strategy

- **Recommended Fix Approach:** Persist the returned pair inside the refresh use case before it resolves, and make the client's token lookup fail closed when the store has no pair rather than falling back to a captured value.
- **Potential Regressions / Side Effects:** Concurrent refreshes could clobber one another. Serialise rotation per session, and add a test that two overlapping refreshes leave exactly one final pair in the store.

The fix is deliberately local: it does not change the wire protocol or the retry policy. The audit trail should record the rotation so operators can correlate a 401 burst with the store write, which is what made this defect expensive to diagnose in the first place.
