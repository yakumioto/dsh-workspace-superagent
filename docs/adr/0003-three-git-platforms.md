# ADR 0003 — Stage 3: three Git platforms behind one ForgePort

Date: 2026-12-19 · Status: accepted · Stage: 3 (GitHub, GitLab, Gitea compatibility)

> **Update (2026-12-23, issue #106):** `tokenRef` may hold a direct platform token as well as a credential reference; see ADR 0021 for the resolution order and masking rules.
>
> **Amended (2026-12-26, issue #160):** a fourth platform, Gitee, joins the ForgePort; see ADR 0029.

## Context

Stage 1/2 implemented only GitHub (`gh` CLI + HMAC webhook). Requirement §1 and §8 stage 4 require the same core flow on GitHub, GitLab and Gitea, recording versions, passing items, limits and gaps. The DSH host has no forge seam for Gitea and stage 1 already chose a plugin-owned forge adapter, so all three platforms are plugin adapters.

## Decisions

1. **One project shape, three adapters.** `WorkspaceBinding.project` is `{ forge: 'github'|'gitlab'|'gitea', host, repository, apiUrl?, tokenRef? }`. `lib/forge/index.js` (`createForgeRegistry`) builds a ForgePort per project (cached by forge+host+apiUrl+tokenRef+command): GitHub over `gh` (unchanged), GitLab and Gitea over their REST APIs (`lib/forge/gitlab.js`, `lib/forge/gitea.js`) with the same seven methods. Tokens resolve through `ctx.credentials`/environment by `tokenRef`, never into the model context. Core code only sees the ForgePort interface and the registry. Platform-specific PR-head refs (`refs/pull/<n>/head` vs `refs/merge-requests/<n>/head`) also come from the registry (`reviewHeadRefs`), not from branches in `core/worktrees.js`.
2. **One webhook route per platform.** `/superagent/github` (HMAC `X-Hub-Signature-256`), `/superagent/gitea` (HMAC `X-Gitea-Signature`, also the GitHub-compatible header), `/superagent/gitlab` (`X-Gitlab-Token` or, when a signing token is configured, the Standard Webhooks `webhook-signature` HMAC over `id.timestamp.body`). The route reads the body only to pick which workspace's secret to use, then `lib/forge/webhooks.js` verifies before normalizing; a bad signature is rejected without trusting the payload; `X-Gitea-Event-Type` / `X-Gitlab-Event` select the mapping and the platform's own delivery ID is the idempotency key (`X-Gitea-Delivery`; for GitLab the `webhook-id`/`Idempotency-Key` header).
3. **Platform-specific fetch refs.** Review Runs fetch `refs/pull/<n>/head` on GitHub/Gitea and `refs/merge-requests/<n>/head` on GitLab (`lib/core/worktrees.js`).
4. **Honest platform gaps.** Gitea 1.22 has no CI status webhook, so a failed Gitea CI does not trigger a repair Run (no polling fallback is implemented). Review events carry no reviewer login/time on Gitea; the actor is `sender.login` and the version is the PR `updated_at`. GitLab is verified on a real local GitLab CE 17.10.0 (Issue/MR/Note hooks, real REST) as well as an in-process REST v4 stub; observed differences (non-ISO `updated_at`, same-second events sharing a version, async mergeability) are handled in `gitlab-events.js`/`router.js`.
5. **Comment text never overwrites the ticket body.** A review/comment event's `body` is the comment, not the Issue/PR description; the router keeps the existing ticket body for comment-like kinds.

## Consequences

- Adding a platform is an adapter plus a route; the core model and state machine stay platform-neutral.
- GitHub behaviour is unchanged (default `forge: github`).
- Limits are documented in `docs/research/stage3-git-platforms.md`; they are explicit gaps, not silent passes. (The stage-3 verification harness that produced the GitLab and Gitea evidence was later removed from the repository — see ADR 0042.)
