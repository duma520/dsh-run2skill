<p align="center">
  <img src="docs/assets/run2skill-hero.png" alt="Run2Skill — Teach once. Reuse the skill." width="1000" />
</p>

<p align="center"><strong>Turn today's lessons into tomorrow's skills.</strong></p>

<p align="center">
  <img src="https://img.shields.io/badge/version-1.40.6-247C78" alt="version 1.40.6" />
  <img src="https://img.shields.io/badge/DSH-%3E%3D0.2.2--rc.1-153B3C" alt="Supports any DSH from 0.2.2-rc.1 upwards (alpha/rc included)" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-EAB45C" alt="MIT license" /></a>
</p>

> **This is the duma520 fork (`@duma520/dsh-run2skill` v1.40.6).**
>
> Upstream: [qkycir-123/dsh-run2skill](https://github.com/qkycir-123/dsh-run2skill) v1.0.0.
>
> 1.12.0 makes the "semantic detection incomplete" code diagnosable. 33 historical batches were recorded as `INVALID_DETECTOR_OUTPUT`, but the store kept only a digest of the model answer, so "the model returned the wrong shape" and "the model cited evidence it may not cite" were indistinguishable afterwards - which is why that code kept recurring without ever being properly fixed. Both branches now leave a trace: the shape branch records the Zod issue path, the evidence branch records the refused digests, and both carry a bounded excerpt of the model text (under 400 characters, newlines flattened) in the plugin log as `plugin.detector_invalid_output`.
>
> 1.13.0 makes the earlier "this Session never enters scope" blockage visible. After 1.9.x fixed the preset digest mismatch, this machine still refreshed `V2_SESSION_PRESET_GENERATION_UNAVAILABLE` every 30-60 seconds (60 times in one hour), and it is the same class of bug as the baseline one: the four failure paths in `acquireStockColdPreset` (preset is not `standard`, no generation is available, the mount does not qualify, the configuration cannot be resolved) all `return undefined`, `currentStockPresetMount` collapses "zero standard mounts" and "more than one" into the same result, and the `catch` swallows whether the preset registry threw `not-found` or `invalid` - so "another Agent holds the mount" and "the preset itself is broken" looked identical. Each path now reports a fixed slug (`PRESET_NOT_STANDARD`, `PRESET_SCOPE_UNAVAILABLE`, `PRESET_MOUNT_NOT_LIVE`, `PRESET_MOUNT_AMBIGUOUS`, `PRESET_MOUNT_STALE`, `PRESET_CONFIGURATION_UNRESOLVED`) through the `plugin.preset_failure` plugin log. No acceptance rule was relaxed.
>
> 1.14.0 actually fixes "this Session never enters scope". Once 1.13.0 made the failure diagnosable, the log answered immediately: `PRESET_MOUNT_AMBIGUOUS` - "more than one live standard mount". The cold path was counting standard mounts **across the whole Host** instead of matching the generation it had just leased. Cordis retires a preset generation lazily: it stays live while any older Session still holds it, so as long as one older Session stayed open, **every new Session failed once**, every 30-60 seconds, forever. The warm path (`standingMountFor`) has always matched on the parent scope key; the cold path was the exception. It now accepts only the key it leased. Two mounts claiming the same key still counts as corruption, and a missing mount still fails - nothing was relaxed.
>
> The fork adds four things on top of the upstream rename: **① the `peerDependencies` allow-list became a `>=0.2.2-rc.1` floor with no upper bound** (a future DSH upgrade, alpha or rc included, is no longer rejected by the plugin gate); **② four observability and rollback capabilities** (an own JSONL log, a runtime generation self-check, skill-usage recall telemetry, publication history snapshots); **③ a left sidebar entry** and much plainer wording for pending items; **④ three UI fixes in 1.4.0** — the panel scrolls, auto-skipped attempts fold into one row, and advanced recall is explained. The package is renamed to `@duma520/dsh-run2skill` so it can replace the original on the same machine.
>
> - Upstream 1.0.0 is rejected by the DSH 0.2.3-alpha.2 plugin gate ("incompatible … requires 0.2.2-rc.1 \|\| 0.2.2-rc.3").
> - **The 1.2.0 capabilities borrow design ideas only; the code is all original and adds no new `@deepseek-ai/*` dependency.**
> - 1.4.1 replaced the maintainer machine paths left in the docs with neutral example paths, and taught the publish gate to detect any absolute drive path. 1.4.2 cleared all 23 known dev-dependency advisories (`undici`, `vite`, `fast-uri`, `ansi-regex`, `source-map-js`, `katex` and friends) with zero change to the plugin runtime code. 1.4.3 fixes two real defects: **the "Skill distillery" panel opened from the left sidebar showed six empty sections**, because the sidebar path renders the page directly instead of going through the host `inject`, so it never received the session/workspace subscriptions and the scope degraded to user-only, which the backend rejects as a scope conflict; the panel now subscribes on its own and remembers the last genuinely selected session. Second, the "agent scope unavailable" health code kept firing with no explanation because the `catch` was empty; the underlying error is now written to the log (`plugin.scope_unavailable`) instead of being swallowed.
. 1.5.0 attacks the root cause of **why it never learned a single Skill**, and adds a button that clears the board at once. Three real defects: **an answer that mixes `reasoning` and `tool-call` blocks made the whole Turn observation incomplete** — and that mixed shape is the normal shape of a model answer, so 245 of 265 historical Turns died on this one rule; an incomplete observation must drop its evidence by contract, so the detector received none and rejected every model answer as unbound, which is exactly the "stuck at semantic detection" symptom. **The route-backfill branch could never fire** — a flag was set to "bound" on the very first scan of a Session, when the route was still empty, so "read further back in the log to recover the route" never ran; 11 of 20 Turns had no `request/header` inside the Turn window and relied entirely on inheritance, so losing it failed the whole batch as `ROUTE_UNAVAILABLE` (419 historical batches). **Turns carrying images are no longer dropped wholesale** — if a Turn has at least one text block, only the text is used as evidence (image-only Turns still fail closed rather than guessing). The pending list also gains **dismiss all**: one click clears every item whose only option was "dismiss", items offering "retry" are left untouched and stay listed for a separate decision, the button shows for any count, and a confirmation states that nothing is deleted.
. 1.6.0 closes the "no route means dead on arrival" path: the settings page gains a **which model should semantic detection use** section where you can pin the provider / model used for detection and add one fallback. `request/header` is the only event that proves which route a Turn actually used, and DSH does not log it on every Turn, so those Turns have no observable route at all and used to be failed permanently and never retried. They now run on the model you pick here; a Turn that does carry usable route information still wins over it. The catalog is read live from the providers wired up on this machine, picking a provider clears the model (so no cross-provider pair can be stored), and hosts without a catalog fall back to free text. Batches produced through a fallback carry a `fallback` marker so you can tell later that they were not run on the Session’s own model. Leaving both blank keeps the 1.5.0 behaviour exactly.
1.6.2 fixes two wiring mistakes that made shipped features unreachable. (1) The model catalog never loaded: `model-catalog/list` and the `recall-telemetry/list` used by "skill usage" were implemented but never added to the client endpoint allow-list, so every call threw "unknown endpoint" and the settings page fell back to free-text provider/model boxes forever. (2) The panel could not scroll: the sidebar container has no fixed height, so `height:100%` degraded to `auto` and the page neither filled nor scrolled. It now declares `max-height` plus explicit scrollbar styling, because some host themes set the scrollbar width to 0 and a scrollable area stays invisible. The model field is also always a dropdown whenever the catalog is readable; it only falls back to free text for a provider that listed no models at all.
1.7.0 replaces the "primary + fallback" pair with **a user-ordered candidate list**, and finally fixes panel scrolling. (1) You are no longer limited to two slots, and no longer forced to pick a provider before a model: the section is now an ordered list of up to 8 provider+model rows that you reorder with up/down/delete. Detection walks the list top-down and the first usable route wins. It is stored in the plugin's own storage domain instead of the host config-form chain — so "the value bounces back to unset" is gone at the root, and a failed save now shows the host's own message (`not saved: <reason>`) instead of silently reverting. (2) Scrolling: the plugin used to stack its own `height:100%` + `max-height:calc(100vh - 88px)` + `overflow-y:auto` container on top of the host containers that already scroll (`.pageBody` on the plugin detail page, `.mainPanel` in the sidebar). The inner container was taller than the space it had, so the outer one clipped it without ever scrolling. 1.4.0 and 1.6.2 both tried to fix this by adding declarations to that inner layer — the wrong direction. v1.7.0 removed it entirely and left scrolling to the host, which fixed the detail page but **left the sidebar unable to scroll at all** (see 1.7.1). Layout rules for `[data-run2skill-detection-route]` were also added; their absence was why the two selects were squeezed onto one line.
1.7.1 corrects the 1.7.0 scrolling conclusion: **the same page mounts in two places whose parents behave differently**. The plugin detail page `.pageBody` scrolls by itself; the sidebar `.mainPanel` does not (it only has `flex:1; min-height:0`, and the `.centreCol` above it is `overflow:hidden`, so overflow is simply clipped). Leaving scrolling to the host therefore held only for the detail page, and the sidebar could not scroll at all. `.page` now declares `height:100% + overflow-y:auto` itself: the sidebar parent has a definite height, so it scrolls on its own; on the detail page the wrapper height is auto, so `height:100%` resolves to content height, no overflow occurs, and the host still scrolls - no double scrollbar. Thin scrollbar styling is restored too, since some themes set the global scrollbar width to 0 (scrollable but invisible).
1.8.0 fixes the two real causes of "semantic detection incomplete". (1) **Many tool calls is not a broken Turn**: when a single Turn made 500+ tool calls, the old code marked the whole observation incomplete and then dropped the already-extracted user words to an empty array. With no evidence left, every model answer failed the binding check and the batch was rejected as an invalid model output. Overflow now only truncates the summary (earliest 32 entries kept) instead of invalidating the observation. (2) **"Nothing to learn" is not an error**: when every user message in a batch is a screenshot with no citable words, no answer can succeed, yet the old code surfaced it as "needs attention" for the user to act on, which they could not. Such batches are now recorded as "nothing to save here" and skipped silently.
1.8.1 the real cause of "cannot see everything": **Grid was flattening every row**. The two earlier attempts (1.7.0 / 1.7.1) all adjusted the page's own `height` / `max-height` / `overflow` and were aiming at the wrong thing - the page does not overflow at all (`scrollHeight === clientHeight`), which is why no scrollbar appeared. The actual cause: `.page` is `display:grid` with a definite height, and every `.section` carries `overflow:hidden`; per spec, **a grid item whose overflow is not `visible` has its automatic minimum size changed from `min-content` to `0`**, so grid squashed all 7 rows equally to fit the container and each section clipped its own content. That is also why phone, tablet and desktop all looked the same. The fix is two lines: `grid-auto-rows:max-content` + `align-content:start`. Verified in a real Chrome: before, each section was 65px tall (its body needed 117px) and the page could not scroll; after, each is 122-195px and it scrolls.
1.9.0 fixes why **the whole learning pipeline never produced a single Skill**. The feature had never actually run: `proposal_lineages` was always 0. Three layers of the same contract: (1) the plugin pins DeepSeek Harness's own standard preset composition as a `sha256` whitelist, so any upstream release makes the digest mismatch, `captureRootConfiguration` throws `V2_ROOT_CONFIGURATION_UNAVAILABLE`, and that Agent never enters scope (4667 occurrences in the local log); (2) that failure was swallowed into a single generic `AGENT_SCOPE_UNAVAILABLE` health code (8101 occurrences), hiding the real cause; (3) resolving the preset's own `skills` directory relies on module layout inside the asar and bailed out on failure, while `supportedConfiguration` demanded an empty `customSkillDirs` in exactly that case - but the official preset declares one. Now the digest is preferred and a structural check backs it up (preset is `standard` and the composition still contains `dsh-skill-filesystem`); the live fiber config and `supportedConfiguration` checks remain, so a genuinely alien composition is still rejected. The failure now also gets its own health code instead of being folded into the generic one.
1.9.1 fixes the fact that 1.9.0 never took effect. The 1.9.0 structural fallback recursed only through `insert`, but the shipped preset declares `dsh-skill-filesystem` under `insert[0].config.plugins[]` - three levels deep - so the fallback returned `false` every time and never fired at all. That was found by running a probe against the real `standard.patch.yml` inside this machine's app.asar: `false` before the fix, `true` on the same file after it.
1.10.0 stops looking only at the narrow slice of one Session. Before this, a single experience could only be learned from five Turns of **one** conversation, so a workflow split across two Sessions (two or three Turns each) never reached the threshold and nothing ever connected the halves - and a pattern repeated across unrelated projects was invisible. The detection stage now receives context first: what this project has already learned, plus patterns **independently learned by two or more unrelated projects** (`projectCount` says how many). It is context, not evidence - the model may use it to avoid re-learning and to write `applicabilitySummary` and `keySteps` with the whole project in view, but every citation must still come from the frozen observations and no `evidenceDigests` value may be taken from it. Promotion needs two distinct workspaces; repeats inside one project count once, because that is a habit rather than independent confirmation. At most 12 entries, 300-character summaries and 6 steps, and this block is the first thing dropped when the input budget is tight - it changes wording, not conclusions.

. 1.6.1 fixes a sentence that was actively misleading. Cases like "a brand new Session that has not picked a workspace yet" or "the Session directory is not inside any registered project" are **perfectly normal**, but the backend answered them with the same `conflict` and the UI reported it as "cannot read the learning status, probably a scope mismatch", which reads like a broken plugin. Those now come back as `UNSCOPED` and say plainly that the Session is not in the current project (possibly brand new without a workspace, or its directory is outside the project). The real error copy no longer offers "scope mismatch" as the default explanation either. The other direction is untouched: a Session that really is bound to a project, asked through the user-only scope, is still refused — that side is the actual boundary crossing and must not be relaxed along with this.
> - **A full process restart of the DSH desktop app is required** (closing the window or reloading does not count). See [软件升级迭代记录.md](软件升级迭代记录.md) for the full change log.
> - Not published to npm; used locally via `link:`.

<p align="center">
  <a href="#install">Install</a> · <a href="#see-the-complete-flow">Full flow</a> · <a href="docs/compatibility.md">Compatibility</a> · <a href="CHANGELOG.md">Changelog</a> · <a href="README.md">中文</a>
</p>

Run2Skill turns the corrections, constraints, and workflows you teach an Agent in DeepSeek Harness (DSH) into reusable Skills. Review a draft, request changes, and approve it to save.

## See the complete flow

![Run2Skill: open the plugin, review a draft, and save](docs/assets/run2skill-demo.gif)

*Main-branch interface · sample draft walkthrough*

1. Open **Sidebar → Plugins → Run2Skill**.
2. Review the draft’s purpose, scope, source conversation, and full content.
3. Request changes or **approve and save**.
4. Check **Recent activity**. The Skill is ready for a related task.

<details>
<summary>View key screens</summary>

![Draft inbox](docs/assets/01-proposal-inbox.png)

![Draft sources and content](docs/assets/02-review-details.png)

![Saved Skill and recent activity](docs/assets/03-saved-activity.png)

</details>

## Install

### On this machine (DSH 0.2.3-alpha.2 desktop) — read this section

This fork is **not distributed via npm**. It is mounted from a local directory with `link:`. Every step below was verified on 2026-11-25.

1. **Prepare the plugin directory**: the examples below use `D:\dsh-plugins\dsh-run2skill`; anywhere works, just remember where you put it.

   > **A fresh clone from GitHub has no `lib\`** — the repo ships source only and build output is in `.gitignore`. Build it once first:
   > ```bash
   > pnpm install
   > pnpm run build
   > ```
   > That produces 8 files in `lib\`: `client.js`, `index.js`, `index.d.ts`, `typert.host.js`, `typert.host.d.ts`, `typert.remote-client.js`, `typert.remote-client.d.ts`, `contract-*.js`.
   > Copying `version/20261125-v4/lib/` from the local backup directory works too — byte-identical.

   Steps 2–6 keep using that example path; replace it with your own if you installed elsewhere.
2. **Register the dependency** in `%USERPROFILE%\.dsh\profiles\desktop\package.json`:
   ```json
   "@duma520/dsh-run2skill": "link:D:/dsh-plugins/dsh-run2skill"
   ```
3. **Add** `"@duma520/dsh-run2skill"` to the `dsh.profile.bundles` array. Without it the host never assembles the Host/Client halves.
4. **Create the directory symlink** under `%USERPROFILE%\.dsh\profiles\desktop\node_modules\@duma520\`:
   ```cmd
   mklink /D dsh-run2skill D:\dsh-plugins\dsh-run2skill
   ```
   If permission is denied, use `python -c "import os; os.symlink(r'D:\dsh-plugins\dsh-run2skill','dsh-run2skill',target_is_directory=True)"`.
5. **Edit `cordis.patch.yml`**: in the `- id: run2skill` block set `name` to `"@duma520/dsh-run2skill"` — **the quotes are mandatory**, because a bare scalar starting with `@` is invalid YAML.
6. **Quit the DSH desktop app completely and restart it.** The bundle manifest and client modules are assembled only at boot; hot reload does not apply them.

After restart, the **Plugins** page should list `dsh-run2skill` at version `1.10.0` with no red incompatibility banner.

### Why the `dsh plugin` CLI cannot be used here

`dsh plugin --profile desktop ...` fails with:

```
error: profile "desktop" is managed exclusively by the Electron application
```

The desktop profile is owned exclusively by the DSH Electron app. Configure it manually as above, or use the GUI plugin market's "install bundle" action.

### Upstream install instructions (Web / Mac / older Windows)

Kept for reference on other hosts. Note that `dsh-run2skill@1.0.0` is rejected by the DSH 0.2.3-alpha.2 gate.

**Web (DSH 0.2.2-rc.1)**: install Node.js `>=24.9.0` and make sure `pnpm` and `dsh` are available. Install `1.0.0`:

```bash
dsh plugin --profile web add dsh-run2skill@1.0.0
```

**Mac Desktop (DSH 0.2.2-rc.3).** On first launch, use **Manage dsh Command… → Install** in the app menu. Quit DSH completely and run this in a new terminal.

```bash
dsh plugin --profile desktop add dsh-run2skill@1.0.0
```

**Windows Desktop (DSH 0.2.0-rc.2)**: set up the command through **Manage dsh Command…**. Complete the first launch, exit the app, and install `0.5.0-alpha.4`:

```bash
dsh plugin --profile desktop add dsh-run2skill@0.5.0-alpha.4
```

Restart DSH after installation. Run2Skill uses the model selected in the current session. See [Compatibility](docs/compatibility.md) for version details.

## Use

Work with your Agent as usual and describe the practices you want to reuse:

- **Correction**: “Write a failing test before changing the implementation.”
- **Constraint**: “Use Chinese for GitHub copy in this project.”
- **Workflow**: “Check the upstream version, then run compatibility checks.”
- **Save request**: “Save this workflow as a Skill for reuse.”

Run2Skill organizes lessons when the session is idle or you request a save. DSH notifies you when a draft needs review. You can also open the plugin and choose **Organize this session now**.

Each draft includes its source conversation. Approve it, request changes, or discard it. Save Skills for the **current project** or **all projects**, using DSH’s default Skill directories.

## Settings

- **Learning status**: see the current session’s progress. Drafts are generated automatically while the plugin is enabled. You can also request immediate processing.
- **Recent activity**: see Skills created or updated in the last seven days.
- **Clear all caches**: preview and clear pending drafts and intermediate data, keeping saved Skills, conversations, and DSH settings.

Run2Skill manages drafts locally and sends selected, redacted conversation excerpts to the current model. See [Storage and upgrades](docs/storage-and-upgrades.md).

## Sidebar entry (since 1.3.0)

Once enabled, the left navigation gains a **Skill distillery** row (below **Turn notifications**). Clicking it opens this plugin's full-page panel, identical to the configuration area on the plugin detail page.

| Where | What it looks like | What it does |
| --- | --- | --- |
| Left navigation | A row labelled **Skill distillery** with a ✨ icon | Switches to the full-page panel |
| Plugin detail page | An **Open Skill distillery** button | Same |
| Main panel | Full-page UI | Run state, pending items, recent activity, skill usage, settings |

If the row does not appear, the host is older and has no `layout` service; sidebar registration is skipped on purpose (the settings page and detail page still work). Use **Plugins → dsh-run2skill → Configure** instead.

## What the pending items mean (copy rewritten in 1.3.0, auto-skips folded away in 1.4.0)

Every row under **Needs attention** is **one experience that could not be distilled automatically**. It is not a crash, and it does not touch existing Skills or session logs. Two cases cover almost everything:

| Title on screen | What actually happened | What to do |
| --- | --- | --- |
| This experience is left alone for now | You kept talking after that stretch, so distilling from the old tail could be inaccurate and the plugin stopped | Nothing; restate the practice later if you still want it |
| Needs your confirmation whether it was already saved | The Skill list from before that conversation is missing, so the plugin cannot tell whether the same Skill already exists | Click **Do not process this experience**, or restate it |

Each card also carries a **one-line progress summary** (e.g. `Stopped at "duplicate-save check"; later steps never started.`) and a collapsible **technical details** block with the per-stage state and the model used.

Buttons:

- **Do not process this experience**: removes the row from the list only. Existing Skills, session logs and plugin logs are **not deleted**.
- **Retry the lookup once**: only shown when the catalog scan failed temporarily.
- **Use the existing Skill, skip the draft**: only shown when a duplicate is suspected.

## Should you turn on advanced recall? (explained properly in 1.4.0)

**Off by default, and off is right for almost everyone.**

| | Off (default, recommended) | On |
| --- | --- | --- |
| How it matches | Reads each Skill summary page by page | Computes semantic vectors first, then verifies body coverage |
| External service | None, everything stays local | **Your own embedding service** (endpoint, model, credential env var name) |
| Cost | No extra cost | Every lookup calls your service and bills on your account |
| Suited for | Dozens of Skills | Hundreds of Skills where page-by-page gets slow |
| When it cannot connect | — | Falls back to standard recall silently; nothing fails |

The test is simple: **if you have never stood up an embedding service, leave it off.** Turning it on without one just makes every lookup wait for a connection that will fail, then fall back anyway.

## What 1.2.0 adds

Four capabilities about diagnosing, rolling back, and telling versions apart. None of them changes the upstream workflow.

### 1. A file log the plugin owns

- Path: `~/.dsh/dsh-run2skill/logs/run2skill.log` (on Windows, `%USERPROFILE%\.dsh\dsh-run2skill\logs\run2skill.log`).
- Format: one JSON object per line with `ts` / `level` / `name` / `message` / `args`. File mode `0600`.
- Rotation: once a file exceeds **5 MB** it is renamed to `run2skill.log.1` (one previous file, no unbounded growth).
- Redaction: every field is redacted before writing. Password-style key/value assignments, authentication headers, bearer tokens and credentials embedded in URLs become `[REDACTED]`; structured fields (numbers, booleans, arrays) are kept as-is.
- Safety valve: **a log write failure is never thrown** — logging must not break the agent loop.
- What gets logged: plugin apply/ready/dispose, ingress health codes, stale-generation warnings, failed generation probes.

### 2. Runtime generation self-check

At module import the plugin fingerprints the code it is actually running (12-char SHA-1). Each settings-page read re-reads the same file from disk and compares:

- Matching: nothing is shown.
- Disk already replaced (you updated but did not restart): a red banner appears at the top of the settings page stating that the running plugin is older than what sits on disk and that DSH must be restarted.
- Either side unreadable: **no warning** (a false alarm is worse than a missed one).

> Why: DSH plugin UI changes do not appear on hot reload, so previously the only signal was "I changed it and nothing happened". Now it says so directly. Probes are throttled to once per 60 seconds.

### 3. Skill usage (recall telemetry)

A new collapsible "Skill usage" section lists, for the **last 30 days**, how often each Skill's body was read out and handed to the model:

- Source: computed on read from the v2 domain's `experience_intents` recall candidates. **No derived index is persisted** — the same fact is not stored twice and cannot drift.
- Counting: a candidate counts only when `bodyDigest` exists (the body really was read); retries inside one recall do not double-count.
- Scope: `this project only` / `all projects` / `unknown origin`. Project-level records require a resolvable workspace, otherwise they are dropped — **numbers from different workspaces are never merged into one misleading total**.
- Honest limit (also stated in the UI): **this only means the body was handed to the model, never that the model used it.**
- Versus "Recent activity": that one is the **write side** (which Skills were created/updated), this one is the **read side** (which Skills were pulled out). They stay separate.

### 4. Publication history snapshots

- Every **merge update** of an existing Skill archives the replaced body to `skills/.run2skill-history/<skill-name>/<content-hash>.md`.
- At most **3 historical versions** per Skill; older ones are pruned by mtime.
- Named by content hash, so a crash retry copies the same bytes to the same name — idempotent by construction.
- First-time creation keeps no history (there is nothing to replace).
- A failed archive **never rolls back** an already-verified publication; the history copy is best-effort.
- To restore, copy `history/<hash>.md` back over `SKILL.md` manually (no automatic rollback button, to avoid clobbering a version you want to keep).

## Update and uninstall

Follow the installation instructions for your host version, then restart DSH.

**Uninstall / roll back this fork** (manual, because the desktop profile cannot use the CLI):

1. Remove `"@duma520/dsh-run2skill"` from `dependencies` and from `dsh.profile.bundles` in `%USERPROFILE%\.dsh\profiles\desktop\package.json`.
2. Remove the `- id: run2skill` block from `cordis.patch.yml` (or comment it out).
3. Delete the symlink `%USERPROFILE%\.dsh\profiles\desktop\node_modules\@duma520\dsh-run2skill`.
4. Restart the DSH desktop app.

**Roll back to the upstream plugin**: rename `node_modules\dsh-run2skill.disabled-by-duma520` back to `node_modules\dsh-run2skill`, then restore `"dsh-run2skill": "1.0.0"` in `dependencies`, `"dsh-run2skill"` in `bundles`, and `name: "dsh-run2skill"` in `cordis.patch.yml`. The pre-change files are backed up in `%USERPROFILE%\.dsh\profiles\desktop\.backup-run2skill\`.

Upstream generic uninstall command (other hosts):

```bash
dsh plugin --profile desktop remove dsh-run2skill
```

For Web, replace `desktop` with `web`. Saved Skills and plugin data remain after uninstalling. To clear caches, use the plugin’s cleanup action before uninstalling.

## Version history

| Version | Date | Change |
| --- | --- | --- |
| 1.0.0 | 2026-11-14 | First stable upstream release |
| 1.1.0 | 2026-11-25 | Forked as `@duma520/dsh-run2skill`; widened peer allow-list for DSH 0.2.3-alpha.2 |
| 1.2.0 | 2026-11-25 | Added four capabilities: own file log, runtime generation self-check, skill recall telemetry, publication history snapshots |
| 1.2.1 | 2026-11-25 | Fix: one truncated Session log made recovery retry forever; also log health codes and recovery failure causes, and cache the historical Session hydration |
| 1.2.2 | 2026-11-25 | Fix: the event allow-list was missing 24 DSH 0.2.3 types, so recovery stayed DEGRADED; unprojectable Sessions are now skipped instead of aborting the batch |
| 1.2.3 | 2026-11-26 | Fix CI: log rotation only applies to regular files (cross-platform), boundary spec neutralises event literals, candidate verification tracks the fork identity |
| 1.3.0 | 2026-11-26 | Adds a left sidebar "Skill distillery" entry; rewrites the pending-item copy into plain language instead of the old catch-all sentence |
| 1.3.1 | 2026-11-26 | Compatibility declaration changed to a `>=0.2.2-rc.1` floor: no upper bound any more, so future DSH upgrades (alpha/rc included) are not blocked by the plugin gate, while hosts older than 0.2.2-rc.1 are still rejected |
| 1.4.0 | 2026-11-26 | Three UI fixes: the panel now scrolls vertically (overflow used to be clipped and unreachable); auto-skipped attempts fold into one summary row with a single bulk acknowledge instead of one card and one fake choice each; advanced recall is now explained (what it does, whether to enable it, what service it needs) |
| 1.4.1 | 2026-11-26 | Docs redaction and a stronger gate: maintainer machine paths left in README/INSTALL/changelog are replaced with neutral example paths, and `probes/candidate/verify.mjs` now detects any absolute drive path and scans git-tracked files, not just the npm tarball |
| 1.4.2 | 2026-11-26 | Dependency hygiene: all 23 known dev-dependency advisories cleared (upgraded `undici`/`vite`/`fast-uri`/`ansi-regex`/`source-map-js`/`vitest`/`jsdom` and pinned `katex` to 0.18.10 via `overrides` in `pnpm-workspace.yaml`); zero change to the plugin runtime code |
| 1.4.3 | 2026-11-26 | Two real defects fixed: the "Skill distillery" panel opened from the left sidebar showed six empty sections (the sidebar path never got the session/workspace subscriptions, so the scope degraded to user-only and the backend rejected it with a scope conflict; the panel now subscribes itself and remembers the last selected session); and the "agent scope unavailable" health code fired with its cause silently swallowed by an empty `catch`, which now writes the reason to the log |
| 1.5.0 | 2026-11-27 | Fixes three root causes of "it never learned a single Skill": an answer mixing reasoning/tool-call blocks made the whole observation incomplete (245 of 265 Turns died there, and the evidence is dropped with it, so detection always failed); the route-backfill branch never fired because its flag bound too early (Turns without request/header failed the batch as ROUTE_UNAVAILABLE); image-carrying Turns now use their text blocks as evidence (image-only still fails closed). Also adds a one-click "dismiss all" for single-option pending items, leaving retryable ones untouched |
| 1.6.0 | 2026-11-27 | The settings page gains "which model should semantic detection use": read the models wired up on this machine, pin a detection model and a fallback, so Turns that never logged their route no longer fail permanently; a half-filled pair is not a configuration, an observed route still wins, and fallback batches are marked |
| 1.6.1 | 2026-11-27 | A new Session that has not picked a workspace, or one whose directory is outside every registered project, is now reported as `UNSCOPED` instead of a scope conflict; the real error copy no longer blames a scope mismatch, and asking a project-bound Session through the user-only scope is still refused |
| 1.6.2 | 2026-11-27 | Two wiring fixes: `model-catalog/list` and `recall-telemetry/list` were missing from the endpoint allow-list, so the catalog never loaded and the settings page could only take typed ids; the sidebar container has no fixed height, so `height:100%` degraded to `auto` and the panel never scrolled — now uses `max-height` with explicit scrollbar styling. The model field is always a dropdown when the catalog is readable |
| 1.7.0 | 2026-11-28 | The "which model does semantic detection use" section becomes a **user-ordered candidate list**: up to 8 provider+model rows, reorderable with up/down/delete, tried top-down until one works — no longer just "primary + fallback", and no longer requiring a provider before a model. Stored in the plugin's own storage domain rather than the host config-form chain, so values no longer bounce back and a failed save shows the host's actual message. Panel scrolling is genuinely fixed: the plugin's own `max-height:calc(100vh-88px)` self-scrolling wrapper used to override the host's scroll container; scrolling is now left to the host |
| 1.7.1 | 2026-11-28 | Corrects the 1.7.0 scrolling conclusion: **the same page mounts in two places whose parents behave differently**. The plugin detail page's `.pageBody` scrolls by itself; the sidebar's `.mainPanel` does not (it only has `flex:1; min-height:0`, and the `.centreCol` above it is `overflow:hidden`, so overflow is simply clipped). "Leave scrolling to the host" therefore held only for the detail page. `.page` now declares `height:100% + overflow-y:auto` itself: in the sidebar the parent has a definite height, so it scrolls on its own; on the detail page the wrapper's height is auto, so `height:100%` resolves to content height, no overflow occurs, and the host still does the scrolling — no double scrollbar. Thin scrollbar styling is restored too, since some themes set global scrollbar width to 0 ("scrollable but invisible") |
| 1.8.0 | 2026-11-28 | Fixes the two real causes of "semantic detection incomplete". (1) **Many tool calls is not a broken Turn**: when one Turn made 500+ tool calls, the old code marked the whole observation incomplete and then dropped the already-extracted user words to an empty array, so no model answer could bind to evidence and every batch was rejected as an invalid model output. Overflow now only truncates the summary (earliest 32 kept) instead of invalidating the observation. (2) **"Nothing to learn" is not an error**: when a batch's user messages are all screenshots with no citable words, any answer fails, and the old code surfaced it as "needs attention" for the user to act on. Such batches are now recorded as "nothing to save here" and skipped silently |
| 1.8.1 | 2026-11-28 | The real cause of "cannot see everything": **Grid was flattening every row**. `.page` is `display:grid` with a definite height and every `.section` carries `overflow:hidden`; per spec a grid item whose overflow is not `visible` has its automatic minimum size changed from `min-content` to `0`, so grid squashed all 7 rows to fit the container and each section clipped its own content. The two earlier attempts (1.7.0 / 1.7.1) adjusted `height` / `max-height` and were aiming at the wrong thing, because the page never overflowed. Fixed with two lines: `grid-auto-rows:max-content` + `align-content:start` |
| 1.9.0 | 2026-11-29 | Fixes why the whole learning pipeline never produced a single Skill (`proposal_lineages` was always 0). The plugin pins DeepSeek Harness's own standard preset composition as a `sha256` whitelist; upgrading to 0.2.3-alpha.2 made the digest mismatch, `captureRootConfiguration` threw `V2_ROOT_CONFIGURATION_UNAVAILABLE`, and that Agent never entered scope (4667 log occurrences). That failure was swallowed into a generic `AGENT_SCOPE_UNAVAILABLE` (8101 occurrences). A third layer: resolving the preset's own `skills` directory relies on module layout inside the asar and bailed out on failure, while `supportedConfiguration` demanded an empty `customSkillDirs` in that case - but the official preset declares one. Now the digest is preferred with a structural fallback (preset is `standard` and the manifest still contains `dsh-skill-filesystem`), while the live fiber and `supportedConfiguration` checks are kept |
| 1.9.1 | 2026-11-29 | Fixes the fact that 1.9.0's structural fallback never took effect. That fallback recursed only through `insert`, but the shipped `standard.patch.yml` declares `dsh-skill-filesystem` under `insert[0].config.plugins[]` - three levels deep - so it returned `false` every time and the baseline stayed `complete: false` forever. The recursion now follows both `insert` and `config.plugins`, with the depth bound raised from 4 to 8. Found by running a probe against the real preset inside app.asar (`false` before, `true` after), not by reading code |
| 1.10.0 | 2026-11-29 | Detection now carries **cross-Session context**. A single experience could only be learned from five Turns of one conversation, so a workflow split across two Sessions never reached the threshold and nothing connected the halves; a pattern repeated across unrelated projects was invisible. The detection stage now receives what this project already learned plus patterns independently learned by two or more unrelated projects, as context (never evidence), so one experience is written with the whole project in view. Cross-project promotion requires two distinct workspaces - repeats inside one project count once. Capped at 12 entries, 300-char summaries, 6 steps, and dropped first when the input budget is tight |
| 1.10.1 | 2026-11-29 | Baseline capture now names its failure. Six paths returned an identical `complete: false` and the `catch` swallowed the exception, so 508 stored batches failed with no explanation. Each branch reports a fixed slug (`BASELINE_SESSION_UNAVAILABLE`, `BASELINE_ROOT_MANIFEST_UNSTABLE`, `BASELINE_RUNTIME_INCOMPLETE`, ...) through a health notice into the plugin log. No acceptance rule was relaxed |
| 1.11.0 | 2026-11-29 | Fixes "one failed capture fails forever". First: `%USERPROFILE%\.agents\skills\ego-browser` is a **dangling junction** whose target was deleted; the context scanner threw on any symlink while the on-disk scanner followed links and skipped missing targets, so the same tree produced two different answers and the whole capture failed (the log showed `BASELINE_THREW`). It now follows links and skips dangling ones, still failing closed on a link that escapes the root. Second: `prepareSessionWindow` compared only the window start and ignored `complete`, so **one failure was reused permanently**. It now reuses a baseline only when it is complete or when the pre-turn boundary has already passed; at the boundary it retries. Third: the silent "runtime undefined means do nothing" branch now logs why, and `catch` keeps the exception text |
| 1.12.0 | 2026-11-29 | Makes the "semantic detection incomplete" code diagnosable. 33 historical batches were recorded as `INVALID_DETECTOR_OUTPUT` but the store kept only a digest of the answer, so "wrong shape" and "cited evidence it may not cite" were indistinguishable afterwards - which is why it kept recurring without ever being properly fixed. Both branches now leave a trace: the shape branch records the Zod issue path, the evidence branch records the refused digests, each with a bounded excerpt of the model text (under 400 characters, newlines flattened) in the plugin log as `plugin.detector_invalid_output` |
| 1.14.0 | 2026-11-29 | Actually fixes "this Session never enters scope". Once 1.13.0 made the failure visible, the log named it: `PRESET_MOUNT_AMBIGUOUS`. The cold path counted `standard` mounts **across the whole Host** instead of matching the generation it had just leased. Cordis retires preset generations lazily, so an older Session keeps its generation live; while any older Session stayed open, **every new Session failed once**, every 30-60 seconds, indefinitely. The warm path `standingMountFor` has always matched on the parent scope key - the cold path was the exception. It now accepts only the key it leased; two mounts on the same key still counts as corruption and a missing mount still fails. |
| 1.13.0 | 2026-11-29 | Makes the earlier "this Session never enters scope" blockage diagnosable. This Session refreshes `V2_SESSION_PRESET_GENERATION_UNAVAILABLE` every 30-60 seconds (60 times in one hour), and it is the same class of bug as the baseline one: the four failure paths in `acquireStockColdPreset` (preset is not `standard`, no generation is available, the mount does not qualify, the configuration cannot be resolved) all `return undefined`, `currentStockPresetMount` collapses "zero standard mounts" and "more than one" into the same result, and the `catch` swallows whether the preset registry threw `not-found` or `invalid`. Each path now reports a fixed slug (`PRESET_NOT_STANDARD`, `PRESET_SCOPE_UNAVAILABLE`, `PRESET_MOUNT_NOT_LIVE`, `PRESET_MOUNT_AMBIGUOUS`, `PRESET_MOUNT_STALE`, `PRESET_CONFIGURATION_UNRESOLVED`) through the `plugin.preset_failure` plugin log. No acceptance rule was relaxed |

See [软件升级迭代记录.md](软件升级迭代记录.md) for the full change log, verification and rollback steps.

## Help and contribute

- This fork: [duma520/dsh-run2skill/issues](https://github.com/duma520/dsh-run2skill/issues)
- Upstream: [qkycir-123/dsh-run2skill/issues](https://github.com/qkycir-123/dsh-run2skill/issues)
- [Compatibility](docs/compatibility.md) · [Changelog](CHANGELOG.md) · [Fork change log](软件升级迭代记录.md)
- [Contributing](CONTRIBUTING.md) · [Maintainer probes](probes/README.md)
- [Product requirements](docs/product/prd.md) · [Architecture and design](docs/architecture/baseline.md)

[MIT License](LICENSE) · [Third-party licenses](THIRD_PARTY_NOTICES.md)
