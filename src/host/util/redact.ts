// Keep credentials out of errors, logs and ticket summaries. Deliberately
// shape-based instead of exact-secret exchange: a secret that leaks into a
// provider error message must not survive to the model or the store.
const PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(gh[pousr]_[A-Za-z0-9]{20,})/g, 'gh***'],
  [/(sk-[A-Za-z0-9_-]{16,})/g, 'sk***'],
  [/(glpat-[A-Za-z0-9_-]{16,})/g, 'glpat-***'],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1***'],
  [/(client_?secret|app_?secret|access_?token|password|secret)("?\s*[:=]\s*"?)([^"\s,}]{6,})/gi, '$1$2***'],
]
export function redact(text: unknown): string {
  let out = String(text ?? '')
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement)
  return out
}
