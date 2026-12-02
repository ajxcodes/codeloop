# [Discovery] - [Bug] Lock release races the next acquisition

**Issue:** #903
**Date:** 2026-09-23
**Author:** CodeLoop Planning Subagent (Read-Only)

---

## 1. Problem Statement & Symptoms

- **Observed Behavior:** Two workers occasionally hold the same named lock at the same time. The overlap is brief, but a shared counter loses an update roughly once every few thousand jobs, and the losing worker never reports an error.
- **Expected Behavior:** A named lock must have at most one owner at any instant, and a worker that cannot acquire it must wait or fail loudly.
- **Affected Components / Paths:** `src/infrastructure/lock/file-lock.ts` (acquire and release), `src/application/worker-loop.ts` (the acquire/release sequence), and the shared counter it guards.

The losing update is always the one whose release closely follows its acquire. When workers sleep between jobs the defect disappears, which is why the first reproduction attempts missed it.

## 2. Root Cause Analysis (RCA)

- **Investigation Steps:** Added a monotonic sequence number to every acquire and release log line. Ran two workers with the sleep removed. Inspected the lock directory after each release. Repeated with a one-millisecond delay after acquire.
- **Identified Failure Mode:** Release removes the lock file by path, not by ownership token. Between the stat that confirms ownership and the unlink, a second worker can replace the file; the first worker then unlinks the second worker's lock, and the second worker's guarded section proceeds believing it is exclusive.
- **Relevant Code References:** `src/infrastructure/lock/file-lock.ts` (path-based unlink), `src/application/worker-loop.ts` (release outside a `finally`).

The sequence-number trace shows a release for owner A immediately after an acquire by owner B, and the unlink lands on B's file. A sleep between jobs widens the window in the other direction, which is why it masked the race.

## 3. Reproduction Steps & Verification Protocol

- **Local Reproduction Command:** Start two workers with the inter-job sleep disabled, run a counter increment in each, and let them run for thirty seconds. Compare the final counter with the number of completed jobs.
- **Failing Test Target:** `tests/infrastructure/file-lock.test.ts` tests acquisition and release serially; it never interleaves them.

The regression test should interleave acquire, acquire, release, release with explicit ordering and assert that the second release does not remove the first owner's file. A stress test should run the two-worker loop and assert the counter equals the job count.

## 4. Remediation Strategy

- **Recommended Fix Approach:** Give each acquisition a unique owner token, write it into the lock file, and make release a compare-and-delete that refuses to unlink a file owned by someone else. Move the release into a `finally` block in the worker loop.
- **Potential Regressions / Side Effects:** A worker that dies while holding the lock leaves an owner file behind. Keep the existing staleness rule for dead owners and make the compare-and-delete tolerate a missing file without raising.

The owner token also makes the lock debuggable: the failure log can name the owner that blocked it. That alone would have shortened this investigation, which relied on sequence numbers invented for the reproduction.
