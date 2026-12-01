# [Discovery] - [Bug] Stale index survives a full re-scan

**Issue:** #902
**Date:** 2026-09-18
**Author:** CodeLoop Planning Subagent (Read-Only)

---

## 1. Problem Statement & Symptoms

- **Observed Behavior:** Running the indexer with `--rebuild` reports that it scanned every document, yet search still returns matches for files deleted several runs earlier. Deleting the cache directory by hand is the only way to make the phantom hits disappear.
- **Expected Behavior:** A full rebuild should replace the index atomically, so no entry from the previous generation survives.
- **Affected Components / Paths:** `src/infrastructure/index/writer.ts` (writes shards), `src/application/rebuild-index.ts` (chooses the destination), and `src/infrastructure/index/query.ts` (reads shards).

The stale entries are always from the immediately preceding generation, never older, which points at a shard that the rebuild writes but never removes. Fresh checkouts do not reproduce because there is no previous generation to leak.

## 2. Root Cause Analysis (RCA)

- **Investigation Steps:** Compared the shard count before and after a rebuild, then listed the directory while the rebuild ran. Captured the inode numbers of each shard across two runs. Replayed with a single deleted document.
- **Identified Failure Mode:** The rebuild writes shards into the live directory and only afterwards clears the generation it believes it replaced. When the document count shrinks, the higher-numbered shards from the old generation are never overwritten, so the old shard keeps serving deleted documents.
- **Relevant Code References:** `src/application/rebuild-index.ts` (writes in place), `src/infrastructure/index/writer.ts` (no generation directory).

The shard-count comparison is conclusive: a rebuild over ten documents after a run over twenty leaves the same number of live shards as the twenty-document run. The extra shards contain the deleted documents and are still referenced by the query layer's glob.

## 3. Reproduction Steps & Verification Protocol

- **Local Reproduction Command:** Index twenty generated documents, delete half of them, then rebuild and query a deleted document's distinctive token. The query returns the deleted document until the cache directory is removed.
- **Failing Test Target:** `tests/application/rebuild-index.test.ts` asserts only that the rebuild exits zero; it never asserts that stale entries are gone.

The regression test should index a corpus, remove some documents, rebuild, and assert that no query returns a removed document. A second assertion should pin the on-disk shard set to the rebuilt generation, so an in-place writer cannot pass by accident.

## 4. Remediation Strategy

- **Recommended Fix Approach:** Build into a fresh generation directory and swap a pointer file at the end. Readers resolve the pointer once per query, so an interrupted rebuild leaves the previous generation intact.
- **Potential Regressions / Side Effects:** The pointer introduces an extra read per query and a cleanup obligation for old generations. Bound the retained generations and delete older directories on the next successful swap.

The generation swap also fixes the interrupted-rebuild case, which currently leaves a half-written index that queries trust. Operators should no longer need to know that a manual cache deletion is the workaround, and the rebuild log should name the generation it activated.
