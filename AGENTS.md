# Repository Instructions (`@futuretea/tea`)

## Repo Contract

This repository uses normative `CONTRACT.md` / `REVIEW.md` contracts:

- Before editing code, read `REVIEW.md` from the repository root down to the target package (closer files override parent files; any referenced skill wiring is mandatory).
- Before design-sensitive changes or touching architectural/primitive boundaries, also read `CONTRACT.md` from the root down—verify existing primitives and single gates first, and do not bypass them.
- Any change that alters architectural boundaries or adds/modifies safety primitives MUST update the affected `CONTRACT.md` in the same change.
- During code review, read `REVIEW.md` from the root down (its review passes and severity calibration are the repository's review standard), and check `CONTRACT.md` whenever boundaries or primitives are touched.
