# ADR 0007 — Pairing-code authorization, direct bot credentials and bot deletion

Date: 2026-12-20 · Status: accepted · Stage: IM bot configuration

Amended in part by ADR 0043: the authorization codes and conversation bindings named below live
in the plugin's own SQLite record store rather than a Host storage domain; the tables and their
keys are unchanged.

## Context

The IM bot was unusable for three reasons found in the live web profile:

1. The bot config's `clientIdRef`/`clientSecretRef` held the actual DingTalk
   AppKey/AppSecret, but the service passed them to `resolveCredentialRef`
   (a `ctx.credentials`/env lookup), so the adapter never got credentials and
   the Stream never connected. Users cannot know their DingTalk `senderStaffId`
   either, so the `allowedUsers`/`allowedGroups` whitelist could never be
   satisfied.
2. `allowedUsers`/`allowedGroups` demanded platform user IDs that an operator
   cannot obtain from the chat.
3. `syncBindings` only flipped an unconfigured bot to `enabled: false`; the record
   stayed in `bots`, so the overview kept listing old bots and a `botId` rename
   left the old row behind.

## Decisions

1. **Credentials are direct values.** The bot config carries `clientId` (AppKey)
   and `clientSecret` (AppSecret) as the actual values; the page renders the
   secret as a password input. `loadCredentials` reads them directly and never
   goes through `ctx.credentials`/the environment. Legacy configs whose
   `clientIdRef`/`clientSecretRef` hold actual values are read as
   `clientId`/`clientSecret`; no destructive migration is done. The values stay
   out of logs/errors/model context (they pass through `redact`).
2. **Authorization is a pairing code, not a whitelist.** A message from a
   target with no grant is stored but not delivered; the bot replies in the same
   conversation with a one-time code (10 minutes, single-use, persisted in the
   storage domain, reused for the same target while unexpired). A direct
   message (`conversationType === '1'`) authorizes its sender (`senderStaffId`);
   a group message (`conversationType === '2'`) authorizes the group
   (`conversationId`, labelled with `conversationTitle`). Operators enter the
   code on the configuration page; **Grants are stored per workspace**, so a
   `botId` rename keeps them, and they can be revoked individually. New admin
   RPC endpoints `authorize` and `revokeGrant` (owner-only) serve the page;
   `describe` and `status` report each workspace's grants on its binding
   (`status.bindings[].grants`), never as one global list. The page manages a
   workspace's grants inside that workspace's card. `authorize` and
   `revokeGrant` accept the workspace's `workspaceId`: a code issued for
   another workspace is refused (`superagent/code-workspace-mismatch`), and a
   grant outside that workspace cannot be revoked through it.
3. **Bot lifecycle is explicit.** A workspace has at most one bot (existing
   structure), and a `(platform, botId)` binding in two workspaces is still
   refused. Changing a workspace's `botId` replaces the bot record and keeps
   grants and history. Removing a bot from the config (unbind checkbox,
   Remove bot button, or deleting the workspace row) deletes the `bots` record
   and that workspace's grants and codes; the overview only shows configured
   bots.

## Consequences

- Existing profiles keep working without editing: `clientIdRef`/`clientSecretRef`
  holding actual values are read as the values; `allowedUsers`/`allowedGroups`
  are simply ignored (no grants exist yet, so the bot asks for a code on the
  first message).
- The `Config` schema drops `clientIdRef`/`clientSecretRef`/`allowedUsers`/
  `allowedGroups`; the admin `normalizeDraft` drops those fields from a saved
  draft (a legacy draft naming them is still read as the values).
- A removed bot's grants are gone; if the bot is re-added to the workspace the
  user has to authorize again.
- Bot credentials are now in the profile's configuration file (like the other
  operator settings), not in a separate credential store; the page never
  displays the secret in plain text.
