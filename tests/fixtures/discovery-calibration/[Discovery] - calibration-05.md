# [Discovery] - [Bug] Nested configuration keys vanish after a merge

**Issue:** #905
**Date:** 2026-10-02
**Author:** CodeLoop Planning Subagent (Read-Only)

---

## 1. Problem Statement & Symptoms

- **Observed Behavior:** Supplying a partial override file silently drops every sibling key under the section it touches. For example, overriding `database.poolSize` removes `database.host` and `database.port`, and the service then connects to the default host.
- **Expected Behavior:** A partial override should merge recursively, changing only the keys it names.
- **Affected Components / Paths:** `src/infrastructure/config/loader.ts` (override merge), `src/domain/config/defaults.ts` (default tree), and the startup validation that trusts the merged result.

The loss is silent because validation treats the default host as valid, so the only symptom is that the service talks to the wrong database. A staging incident traced a data mismatch back to this behaviour.

## 2. Root Cause Analysis (RCA)

- **Investigation Steps:** Loaded a base config and a one-key override, then printed the merged tree. Compared with a deep-merge reference implementation. Traced the loader's use of the spread operator across two levels.
- **Identified Failure Mode:** The merge is a shallow spread at each top-level section: `{ ...base.database, ...override.database }` is applied only when the loader recognises the section, and the fallback branch replaces the whole section. When the override is parsed as a flat dotted map, the fallback runs and the entire section is replaced by the single key.
- **Relevant Code References:** `src/infrastructure/config/loader.ts` (section replacement), `src/domain/config/defaults.ts` (the sibling defaults that disappear).

The printed merged tree confirms the mechanism: after the override, `database` contains exactly one key. Before the override it contains five. Nothing warns, because the schema marks four of the five as optional with defaults.

## 3. Reproduction Steps & Verification Protocol

- **Local Reproduction Command:** Load the sample base configuration, apply an override containing only `database.poolSize`, and print the resolved host. The host is the default rather than the base value.
- **Failing Test Target:** `tests/infrastructure/config-loader.test.ts` covers full-file replacement and a wholly new section, but not a partial override of an existing section.

The regression test should merge a partial override and assert that untouched siblings keep the base values while the named key changes. A table-driven case per section shape would catch a future loader that special-cases one section.

## 4. Remediation Strategy

- **Recommended Fix Approach:** Replace the shallow merge with a recursive object merge that treats arrays as values, and apply it uniformly to every section rather than through per-section branches.
- **Potential Regressions / Side Effects:** An operator who currently uses a partial override to intentionally reset a section to defaults would see the old siblings survive. Document the merge semantics and offer an explicit `null` to remove a key.

The recursive merge also removes the per-section drift that made this defect possible: one branch was correct, the fallback was not, and no test compared them. After the fix, the loader should print the keys it changed so a silent replacement cannot recur unnoticed.
