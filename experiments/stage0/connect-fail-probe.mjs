// What does DWClient.connect() do when credentials are rejected? (No valid creds.)
import { DWClient } from 'dingtalk-stream'
const c = new DWClient({ clientId: 'e0-fake-appkey', clientSecret: 'e0-fake-secret' })
c.config.autoReconnect = false
const t = Date.now()
let thrown = null
try { await c.connect() } catch (e) { thrown = String(e?.message ?? e) }
console.log(JSON.stringify({
  connectReturnedAfterMs: Date.now() - t,
  threw: thrown,
  connected: c.connected,
  registered: c.registered,
  isConnecting: c.isConnecting,
  reconnecting: c.reconnecting,
  note: 'connect() swallows the gateway 401 and resolves; the adapter must treat connected=false as a failed start',
}, null, 1))
process.exit(0)
