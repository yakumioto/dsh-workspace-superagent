import { writeFileSync } from 'node:fs'
export const name = 'e0-storage-probe'
export const inject = ['storageDomain', 'sessions', 'sessionController', 'agents']
export function apply(ctx) {
  setTimeout(async () => {
    const out = { phase: process.env.E0_STORAGE_PHASE, at: new Date().toISOString() }
    try {
      const { z } = await import('/home/mioto/.npm-global/lib/node_modules/@deepseek-ai/dsh/node_modules/zod/index.js')
      const spec = {
        name: 'e0probe', version: 1,
        tables: { items: { valueSchema: z.object({ value: z.string() }) } },
      }
      const domain = await ctx.storageDomain.open(spec)
      const table = domain.table('items')
      if (process.env.E0_STORAGE_PHASE === 'write') {
        await table.put('a', { value: 'from-run-1' })
        await table.put('b', { value: 'x' })
        out.afterPut = { a: table.get('a'), b: table.get('b'), size: table.size }
      } else {
        out.read = { a: table.get('a') ?? null, b: table.get('b') ?? null, size: table.size }
        await table.delete?.('b') ?? table.remove?.('b')
        out.afterDelete = { b: table.get('b') ?? null, size: table.size }
      }
      await domain.close()
      out.closed = true
    } catch (e) { out.error = String(e?.stack ?? e) }
    writeFileSync(`/tmp/e0-dsh/storage-result-${process.env.E0_STORAGE_PHASE}.json`, JSON.stringify(out, null, 1))
    setTimeout(() => process.exit(0), 200)
  }, 1500)
}
