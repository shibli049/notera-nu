# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Repo layout

This is a monorepo. The only app so far is the Chrome extension in `apps/chrome-extension/`. An Android app (`apps/android/`) is planned. User-facing docs are in `apps/chrome-extension/README.md` and `FEATURES.md`; update them when you add a feature. Third-party data attribution goes in `NOTICE.md`. Shared Claude Code setup (subagents, hooks, settings) lives in `.claude/` and is checked in.

## Development

The extension is plain vanilla JS/HTML/CSS (Manifest V3). There is no build step, no runtime dependencies, and no lint config. `apps/chrome-extension/package.json` only holds the `npm test` script and one dev dependency, jsdom (kept on v26 because later versions drop Node 18).

- **Run:** go to `chrome://extensions`, turn on Developer mode, click Load unpacked, and pick `apps/chrome-extension/`. After editing, click reload on the extension's card. Tabs that were already open keep the old content script until you refresh them; until then `chrome.*` calls throw "Extension context invalidated".
- **Quick check:** `node --check <file>.js` checks syntax (all at once: `git ls-files '*.js' | xargs -n1 node --check`), and `python3 -m json.tool manifest.json` validates the manifest.
- **Tests:** `cd apps/chrome-extension && npm install && npm test` (runs `node --test`, Node 26+ as pinned in `.nvmrc`; `npm install` fetches jsdom). Test files are `tests/*.test.js`. `tests/helpers/harness.js` runs the classic scripts in a `vm` context with a fake `self` and `chrome`, and records calls such as `alarms.create`, `tabs.sendMessage` and `action.openPopup`. Objects from that context fail `deepStrictEqual` against plain objects, so pass them through the harness's `plain()` first. `tests/helpers/dom.js` loads the content script into a jsdom page (shadow root, fake `chrome`, `Translator`/`LanguageDetector` stubs, a stubbed `Range.getBoundingClientRect`, a 1024×768 viewport); `tests/content.test.js` uses it. A known bug can be kept as a `todo` test (it runs but doesn't fail the suite). The push guard hook has its own test: `python3 .claude/hooks/test_deny_push_to_main.py`. Still planned: Playwright end-to-end tests (GitHub issue #4). CI runs `npm test` on pushes and PRs, on the Node version in `.nvmrc` (`.github/workflows/test.yml`).
- **Releases:** bump `version` in `manifest.json` in its own commit ("Bump extension version to X.Y.Z").

## Working on issues

When asked to work on the next issue (or "pick an issue", "do the top issue"), follow these steps without stopping to ask, unless an issue is unclear or needs a decision only the user can make:

1. **Pick.** Run the `gh-issue-prioritizer` subagent (`.claude/agents/gh-issue-prioritizer.md`) and ask it for the top issue. Take the issue on its `START NEXT:` line. If it says `none`, report why and stop. If the user named an issue, skip this step and use theirs.
2. **Read it.** `gh issue view <N> --comments`, then read the code it touches.
3. **Branch.** From an up-to-date `main`: `git switch main && git pull --ff-only && git switch -c issue-<N>-<short-slug>`. Never commit on `main`.
4. **Do it.** Make the change, following the architecture notes below. Update `README.md`/`FEATURES.md` for user-facing changes and `NOTICE.md` for new third-party data. Run the quick checks (`node --check`, `json.tool`).
5. **Verify, then ship.** Follow "Finishing a change" below, passing the issue number to the verifier. The PR body gets `Closes #<N>` and a title taken from the issue.

## Finishing a change

After any change to code, tests or the Claude setup in `.claude/` (a refactor, fix or feature, whether or not it came from an issue), don't commit until it has been verified:

1. **Verify.** Run the `change-verifier` subagent (`.claude/agents/change-verifier.md`, which uses the `verify-changes` skill in `.claude/skills/`). Tell it the base branch and what the change is meant to do (the issue number, if any). Don't verify inline yourself: the point is an independent check that isn't swayed by the decisions made while writing the change. The skill has `context: fork` and `agent: change-verifier`, so even when it fires on its own it runs in that isolated subagent, not in the main conversation. Give the verifier facts (base branch, issue, intent), never your own conclusions such as "tests already pass".
2. **On `VERDICT: FAIL`:** fix the findings (by fixing the code, never by weakening a test), then run the verifier again. After 3 failed rounds, stop and report the remaining findings to the user, without committing.
3. **On `VERDICT: PASS`:** ship it without asking:
   - If you are on `main`, first create a branch (`git switch -c <type>/<short-slug>`, or `issue-<N>-<slug>`); uncommitted changes come with you.
   - Commit: small, focused commits with imperative messages (match `git log`). Stage files by name, not `git add -A`.
   - `git push -u origin HEAD`, then `gh pr create --base main`. The PR body has a summary, the verifier's **Tests and checks** table, its **Not verified** list as manual test steps for the reviewer, and `Closes #<N>` if there is an issue.
   - Return the PR URL. List any ISSUE or QUESTION items the verifier raised.

If the user explicitly asks you not to commit or open a PR, verify and report only.

**Never push to `main`.** All changes reach `main` through a PR. A `PreToolUse` hook (`.claude/hooks/deny-push-to-main.py`, set up in `.claude/settings.json`) refuses Claude's `git push` commands that target `main`. It follows `cd`, `git switch`/`checkout`, redirections and wrappers such as `bash -c`, and it blocks when it can't tell the target branch. To get past that, name the branch: `git push -u origin <branch>`. It is a guard against mistakes, not a security boundary, so protect `main` on GitHub too. If you change the hook, run its test.

## Architecture

**No modules.** Every file is a classic script that attaches its API to a global on `self`: `self.NotaStorage`, `self.NotaTranslate`, `self.NotaMerge`, `self.NotaSyncEngine`, `self.NotaDriveBackend`, and so on. Load order matters, and it is set in three places:
- the service worker, through `importScripts(...)` at the top of `background.js`
- the content script, through `content_scripts[].js` in `manifest.json` (`storage.js`, then `translate.js`, then `content.js`)
- the popup, through `<script>` tags in `popup/popup.html` (only `storage.js` today; the popup has no sync or translate code and reaches sync by messaging the background)

When you add a `lib/` file, add it everywhere it's needed. Scripts loaded together share one global scope, which is why every top-level name has a `nota`/`NOTA_` prefix.

**Three contexts, which talk through `chrome.runtime` messages with `type: 'NOTA_*'`:**
- `background.js` (service worker): the context menu, the `open-note-editor` keyboard shortcut (`chrome.commands`), Swedish grammar lookup (`NOTA_SWEDISH_GRAMMAR`, which fetches Språkbanken's Karp `saldom` API), and everything about sync (`NOTA_NOTES_CHANGED`, `NOTA_SYNC_NOW`, `NOTA_GET_SYNC_STATUS`, `NOTA_CONNECT_DRIVE`). Its in-memory state, such as the grammar cache, is lost whenever Chrome stops the worker. Each `onMessage` listener handles only its own types and returns `true` only when it will call `sendResponse` asynchronously.
- `content/content.js`: an IIFE that renders the floating `+` button, the note card and the toasts inside a shadow DOM host. `NOTA_OPEN_EDITOR` (right-click menu, carries the text) and `NOTA_OPEN_EDITOR_FROM_SELECTION` (shortcut; replies `{opened}`) both go through `openEditorForText` and then `showCardAt`.
- `popup/`: the same page serves both the toolbar popup and a full-tab view (`popup.html?view=tab`, which is the only place the quiz appears). It holds the note list, search, pagination, import/export and settings.

**Translation** (`lib/translate.js`) uses Chrome's on-device `LanguageDetector` and `Translator` APIs (Chrome 138+). It runs only in the content script, because those APIs don't exist in service workers. It never throws; if anything fails, it returns the original text. `notaResolveSourceLang` picks the source language in this order:
1. the language the user picked in the card's "From" dropdown (`sourceLang` option);
2. the preferred language (`assumedSourceLang`), if the top guess's confidence is below `NOTA_DETECT_CONFIDENCE_THRESHOLD` (0.7);
3. the preferred language, if it scores at least `NOTA_PREFER_ASSUMED_RATIO` of the top guess. This is for similar languages such as Swedish, Danish and Norwegian. Detector confidences sum to at most 1, so this ratio is capped at (1 − T)/T, about 0.43; a higher value could never apply;
4. otherwise, the top guess.

The card's "Scores" panel shows the detector's raw per-language scores and why a language was chosen. It's hidden unless the `debugEnabled` setting is on.

**Storage** (`lib/storage.js`): every read and write of notes and settings must go through `NotaStorage`.
- Notes are stored in `chrome.storage.local` under `nota_notes_v1`, and settings under `nota_settings`. Settings are merged over `NOTA_DEFAULT_SETTINGS`, so a new setting only needs a default added there.
- Deleting a note doesn't remove it. It sets `deletedAt` and bumps `updatedAt`, leaving a "tombstone" record that tells other devices about the delete when they sync.
- `getAllNotes()` hides tombstones. Anything that reads and then writes the list must use `getAllNotesRaw()` instead, or the tombstones are lost before they can sync.
- User-facing writes send `NOTA_NOTES_CHANGED`, which starts a debounced sync. The sync engine's own write-back passes `{ silent: true }` so it doesn't trigger itself.
- Duplicates are matched by `normalizeText`, not by ID, both when saving and on import, because IDs don't survive CSV or spreadsheet edits. Open popups re-render through `chrome.storage.onChanged`.

**Sync** (`lib/sync/`): sync can be off, use Chrome Sync, or use Google Drive, set by `settings.syncBackend`.
- A sync runs when a note changes (debounced through a 1-minute alarm), every 15 minutes, or when the user clicks Sync now. `engine.js` makes every trigger share one in-flight run.
- Each run pulls from the active backend, merges with the local copy, saves the result locally, and pushes it back. On a `CONCURRENT_WRITE` error it pulls, merges and pushes once more.
- `compression.js` holds the gzip+base64 helpers both backends use. `merge.js` is a pure function: for each note, whichever copy has the newer `updatedAt` wins. Tombstones older than 30 days are purged.
- `chromeSyncBackend.js` gzips and base64-encodes the notes, then splits them across hashed buckets (`hash.js`) to stay inside `chrome.storage.sync` quotas.
- `driveBackend.js` stores one gzipped file in Drive's `appDataFolder` and uses `chrome.identity` with the OAuth client in `manifest.json`. The manifest `key` keeps the extension ID stable so that the OAuth client matches.
