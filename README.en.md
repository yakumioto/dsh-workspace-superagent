# DSH Workspace SuperAgent

[简体中文](README.md) · English

[![DSH Plugin](https://img.shields.io/badge/DSH-Plugin-4D6BFE)](https://github.com/deepseek-ai/DeepSeek-Harness) [![npm version](https://img.shields.io/npm/v/@yakumioto/dsh-workspace-superagent)](https://www.npmjs.com/package/@yakumioto/dsh-workspace-superagent) [![npm monthly downloads](https://img.shields.io/npm/dm/@yakumioto/dsh-workspace-superagent)](https://www.npmjs.com/package/@yakumioto/dsh-workspace-superagent) [![CI](https://github.com/yakumioto/dsh-workspace-superagent/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/yakumioto/dsh-workspace-superagent/actions/workflows/ci.yml) [![MIT license](https://img.shields.io/npm/l/@yakumioto/dsh-workspace-superagent)](https://github.com/yakumioto/dsh-workspace-superagent/blob/main/LICENSE)

**Report a bug in WeChat or DingTalk. Get a pull request to review.**

Workspace SuperAgent is a [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/DeepSeek-Harness) plugin. AI edits the code and runs tests. The bot sends you the review link in the same chat. **Merging into your base branch is always your call.**

## Install from npm

For the DSH `web` profile, run

```sh
dsh plugin --profile web add @yakumioto/dsh-workspace-superagent
```

The npm tarball already contains the build output in `lib/`, so installing from npm needs no build step. A local checkout (`link:`, `file:`, or `plugin_manager install_bundle({ target: "/path/to/checkout" })`) or a GitHub source install loads the sources instead, so run this in the checkout first:

```sh
npm ci && npm run build
```

The repository no longer commits `lib/`; without that step the plugin has no entry point to load.

That command also produces the browser half: `scripts/build.mjs` bundles `src/client/` into `lib/client.js` with esbuild (`exports["./client"]`), and the repository does not commit `client.js`. `npm test` rebuilds that artifact first through `pretest` (`node scripts/build.mjs --client`), so the tests run against the real artifact; use the same command to rebuild only the browser half.

When changing the code, go `npm ci` → `npm run build` → `npm run check`: `check` runs the type check, the build, the version check, the unit tests and lint in that order and stops at the first failure. [Test and lint](docs/guide.en.md#test-and-lint) says where the build output goes and why the step is needed.

[Connect WeChat and GitHub](#try-it-out)

## Say you spot a bug on your phone

> I tapped Save twice on my profile and got two success messages. Can you disable the button while it’s saving?

Send that message to your project’s bot and get on with your day.

1. **Track the request.** The bot opens an issue in your project and sends you a link. AI starts work once the issue meets the rules you’ve set.
2. **Prepare the changes.** AI works in a separate copy of the project, runs tests, and opens a pull request (PR) so you can see what changed.
3. **Get notified.** Once automated checks pass and there are no merge conflicts, the bot lets you know in the original chat.

Spot a missing detail? Leave a review on the pull request.

> If saving fails, please enable the button again so I can retry.

AI follows up on the same pull request. Compare the changes and merge when you’re happy with them.

## Got more than one task?

- **Work in parallel.** Ask AI to add search filters while it fixes the Save button. Each task gets its own working directory and a separate set of changes to review.
- **Split a big task.** When one issue touches too much at once, AI splits it into sub issues (an Epic): the subs run in parallel along their dependencies, AI reviews each sub's changes, merges the passing ones into one integration branch, and hands you a single pull request to merge.
- **Follow up on failed checks.** If a check fails or someone merges other changes first, the plugin asks AI to try a fix or bring the branch up to date and run checks again.
- **Start from an issue.** Open a new issue directly on GitHub, GitLab, Gitea, or Gitee. The chat bot is optional.

## Try it out

Start with a test project only you can change. This example uses WeChat and GitHub.

Open the project in DSH, check that you can commit and push with Git, and sign in to the GitHub CLI (`gh auth login`) on the same computer. Keep DSH running so it can receive your messages.

1. **Choose a project.** In the DSH sidebar, open **Workspace superagent → Workspaces → Add workspace**. Select your project directory and enter the GitHub repository name, such as `your-name/project`. For a trial, turn off **Allow releases confirmed in IM**.
2. **Connect WeChat.** Check **Bind an IM bot**, select WeChat, give the bot an ID such as `my-bot`, and click **Bind with WeChat QR**. Scan the code, confirm, and save. WeChat supports text in private chats only.
3. **Authorize your chat.** Send the bot a private “Hello”. Within 10 minutes, enter the one-time code under **Authorization** for that workspace and click **Add authorization**.
4. **Try a small change.** Once authorized, send “Add ‘Feedback is welcome in Issues’ to the end of the README. Change nothing else.” Look for the task under **Issues** on GitHub, then check **Pull requests** for the changes.

> Connecting a public project? Set **Allowed identities** and **Trigger labels** first to control who can start work and which issues qualify. If both are empty, anyone opening an issue could trigger AI work.

## Learn more

[DingTalk and other platforms](docs/guide.en.md#configuration) · [Updates](docs/guide.en.md#update) · [Full guide](docs/guide.en.md) · [Report a problem](https://github.com/yakumioto/dsh-workspace-superagent/issues) · [Contribute](docs/guide.en.md#contributing) · [MIT license](LICENSE)
