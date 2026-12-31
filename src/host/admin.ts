// Compatibility entry: the operator RPC lives in ./admin/ now.
//
// Every caller — `src/index.ts` and the tests — keeps importing
// `./host/admin.ts`, so the module directory shows up as one flat surface.
export * from './admin/index.ts'
