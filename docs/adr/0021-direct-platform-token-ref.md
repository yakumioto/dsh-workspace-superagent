# ADR 0021 — Direct platform token values in `tokenRef`

Date: 2026-12-23 · Status: accepted · Stage: Git platform credentials (issue #106)

Amends: ADR 0003 (tokens resolve through `ctx.credentials`/environment by
`tokenRef`; that remains true for references while direct values are also accepted)

## Context

`tokenRef` was resolved only as a credential reference (a credential-store key
or environment variable name). An operator who pasted a GitLab personal access
token into the configuration page's token field had the value treated as a
reference name: the badge showed unconfigured, the API request carried no
token, and the field was a plain text input that showed the secret in clear.
The bot credentials already accept direct values and mask their input (ADR 0007).

## Decision

1. **`tokenRef` accepts a reference or a direct value.** A reference-shaped
   value (and not a recognized token shape) resolves through the credential
   store, then the environment variable, and stays unconfigured while
   unresolved. Any other non-empty value is a direct token and counts as
   configured; a resolvable reference reports its source.
2. **Direct tokens never leave the plugin as plaintext.** The configuration
   page renders `tokenRef` as a password input. The describe response returns
   only a masked preview (through `redact`, with a full mask when the value has
   no recognized token shape), and the credential status map uses the same
   preview as its key. Saving a draft whose `tokenRef` is the masked preview of
   the current stored value preserves the stored token, even when the row
   moved to another workspace; typing another value replaces it and clearing
   the field removes it. Credential lookup is not called for a direct token.
3. **References stay compatible.** A reference-shaped value still resolves
   through `ctx.credentials` and then the environment; a resolvable reference
   name remains visible on the page, and its credential status carries the
   source that resolved it.

## Consequences

- Direct GitLab/Gitea tokens are stored in the workspace config and sent in the
  `private-token` / `Authorization` headers like a resolved reference value.
- The stored token survives a page reload and an unchanged save because the
  page only sends back its masked preview.
- A direct token is never passed to the credential service or echoed in
  describe responses or logs; unresolved reference names stay visible and
  unconfigured instead of being sent as literal tokens.
