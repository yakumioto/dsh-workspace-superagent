// Host-side entry point for the Run pump. The implementation lives in
// `src/host/core/runner/` — one module per concern (`execute.ts` for the Run
// lifecycle, `report.ts` for what a Run leaves behind, `intent.ts` for the
// Worker's platform writes, `adopt.ts` for the borrowed host Agent, `scope.ts`
// for the shared leaf helpers and `index.ts` for the assembly) — and this module
// only re-exports it so host callers keep their existing import path.
export * from './runner/index.ts'
