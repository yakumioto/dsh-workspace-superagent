// @ts-nocheck
// Host-side entry point for the duration helpers. The implementation lives in
// `src/shared/duration.ts` so the browser bundle can import the same code; this
// module only re-exports it so host callers keep their existing import path.
export * from '../../shared/duration.ts'
