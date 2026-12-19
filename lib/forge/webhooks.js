// Multi-platform webhook intake: signature/token verification, event name and
// payload parsing, repository identity, and normalization to the shared Event
// shape. Pure except for the injected secret resolver.
import { normalizeGithubEvent, verifyGithubSignature } from './github-events.js'
import { normalizeGiteaEvent, verifyGiteaSignature } from './gitea-events.js'
import { normalizeGitlabEvent, verifyGitlabToken, verifyGitlabSignature } from './gitlab-events.js'

function parseJson(raw) {
  try { return JSON.parse(raw || '{}') } catch { return { __invalid: true } }
}

/** Repository identity in the project's `owner/name` form, per platform payload. */
export function webhookRepository(forge, payload) {
  if (forge === 'gitlab') return String(payload.project?.path_with_namespace ?? payload.repository?.path_with_namespace ?? '')
  return String(payload.repository?.full_name ?? '')
}

/**
 * Parse and verify one delivery.
 * @returns {{ok: boolean, status: number, error?: string, eventName?: string, deliveryId?: string, repository?: string, normalized?: object}}
 */
export function parseWebhook(forge, { headers, raw }, { secret, signingToken } = {}) {
  if (forge === 'github') {
    const eventName = String(headers['x-github-event'] ?? '')
    const deliveryId = String(headers['x-github-delivery'] ?? '')
    if (!eventName || !deliveryId) return { ok: false, status: 400, error: 'missing event or delivery id' }
    if (!secret) return { ok: false, status: 500, error: 'webhook secret not configured' }
    // Verify before parsing the untrusted body.
    if (!verifyGithubSignature(secret, raw, headers['x-hub-signature-256'])) {
      return { ok: false, status: 401, error: 'bad signature' }
    }
    const payload = parseJson(raw)
    return {
      ok: true, eventName, deliveryId,
      repository: webhookRepository('github', payload),
      normalized: normalizeGithubEvent(eventName, payload, deliveryId),
    }
  }
  if (forge === 'gitea') {
    const eventName = String(headers['x-gitea-event'] ?? headers['x-github-event'] ?? '')
    const eventType = String(headers['x-gitea-event-type'] ?? '')
    const deliveryId = String(headers['x-gitea-delivery'] ?? headers['x-github-delivery'] ?? '')
    if (!eventName || !deliveryId) return { ok: false, status: 400, error: 'missing event or delivery id' }
    if (!secret) return { ok: false, status: 500, error: 'webhook secret not configured' }
    const signature = headers['x-gitea-signature'] ?? headers['x-hub-signature-256']
    if (!verifyGiteaSignature(secret, raw, signature)) return { ok: false, status: 401, error: 'bad signature' }
    const payload = parseJson(raw)
    return {
      ok: true, eventName, eventType, deliveryId,
      repository: webhookRepository('gitea', payload),
      normalized: normalizeGiteaEvent(eventName, eventType, payload, deliveryId),
    }
  }
  if (forge === 'gitlab') {
    const eventName = String(headers['x-gitlab-event'] ?? '')
    // `webhook-id` (same as Idempotency-Key) is stable across retries. Older
    // GitLab instances only send X-Gitlab-Event-UUID, which is unique per
    // delivery (recursive webhooks share it); as a last resort use the event
    // UUID so a missing webhook-id never drops the delivery.
    const deliveryId = String(headers['webhook-id'] ?? headers['idempotency-key'] ?? headers['x-gitlab-event-uuid'] ?? '')
    if (!eventName || !deliveryId) return { ok: false, status: 400, error: 'missing event or delivery id' }
    if (signingToken) {
      // Standard Webhooks signing token: HMAC over id.timestamp.body.
      if (!verifyGitlabSignature(signingToken, {
        id: headers['webhook-id'], timestamp: headers['webhook-timestamp'], body: raw,
        signature: headers['webhook-signature'],
      })) return { ok: false, status: 401, error: 'bad signature' }
    } else if (secret) {
      // Legacy secret token: plain X-Gitlab-Token comparison.
      if (!verifyGitlabToken(secret, headers['x-gitlab-token'])) return { ok: false, status: 401, error: 'bad token' }
    } else {
      return { ok: false, status: 500, error: 'webhook secret not configured' }
    }
    const payload = parseJson(raw)
    return {
      ok: true, eventName, deliveryId,
      repository: webhookRepository('gitlab', payload),
      normalized: normalizeGitlabEvent(eventName, payload, deliveryId),
    }
  }
  return { ok: false, status: 400, error: `unknown forge ${forge}` }
}
