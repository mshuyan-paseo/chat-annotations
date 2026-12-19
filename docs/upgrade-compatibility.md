# Upgrade compatibility

v0.2.0 is built on public Paseo plugin APIs: `addAttachmentSource`,
`addComposerPillItem`, `useComposers` / `client.composers`, timeline
transformer/renderer, and `@getpaseo/plugin/client/ui`. The v0.1.x private
surfaces for sending (React Fiber composer discovery, internal hook state,
`sendAgentMessage` hijacking, DOM polling) are removed and stay removed.

One private surface remains, by explicit user decision: the native
selection-menu “批注” item on phones. It is isolated in
`client/native-selection-menu.ts` (the only file allowed to touch private
internals) and depends on:

1. React internal instance handles on host views
   (`__internalInstanceHandle`, `_internalInstanceHandle`,
   `_internalFiberInstanceHandleDEV`, `_reactInternals`) and internal tree
   fields, to locate the plugin-owned message branch.
2. RN Fabric internals (`nativeFabricUIManager.setNativeProps`,
   `stateNode.node`, `stateNode.canonical.currentProps/viewConfig`) to apply
   and track injected props.
3. The host Markdown native view's `contextMenuItems` /
   `onContextMenuItemPress` props; the public SDK `Markdown` accepts only
   `children`, so no public API can add a selection-menu item.

Risk and degradation: any of these surfaces may change in a future client.
The injector feature-detects them; when absent, misshapen, or throwing, it
gives up silently (one `console.warn` per plugin load) without affecting
message rendering, text selection itself, or sending. Users keep the
message-level “批注” button and the manual-quote fallback. Injection is
re-synced on plugin component renders only (no polling); a host-side prop
reset that does not re-render the plugin row can temporarily hide the menu
item until the next render.

The manifest requires Paseo `>=0.21.5` (fleet-unified floor; the previous
cross-platform floor was min(PC 0.21.5, iOS 0.21.4)); the SDK is aligned to `0.22.0`. The attachment and
subscription contracts were verified against the installed client and daemon:

- Running sessions accept an empty prompt when attachments are present; the
  send button and Enter both use the official submit path.
- Plugin attachments travel as `plugin_resource`, are converted to
  `{ type: "text", text: item.text }` for the model, and render as removable
  pills in the composer and as attachment labels in chat history.
- `composers({ agentId })` resolves the composer even when its tab is not
  focused, so selection menus outside the composer can attach.
- `defineSubscription` / `server.handle` async subscription handlers and
  `client.subscribe` carry the real-time draft watch (`annotations.state.watch`);
  every platform reads and writes the host-persisted drafts through
  `mobile.annotations.state`, whose snapshots carry `epoch`/`seq` so stale RPC
  responses and pushes never roll state back. Browser localStorage persistence
  is removed; unsent drafts sync across phone, desktop and browser windows.

Web selection reading still uses DOM APIs (guarded, web-only file) because the
SDK exposes no selected-text API; it relies on the stable `data-message-id` /
`data-history-row-id` row attributes and tags panes from public pill props.
If a future client changes those attributes, selection attribution degrades
to "no annotation menu" rather than misattributing quotes.

## Web anchor hardening and diagnostics

Pane tagging uses the union selector
`[data-testid="agent-chat-scroll"], #agent-chat-scroll-web-dom-scroll,
#agent-chat-scroll-web-dom-virtualized` and filters matches nested inside
another match, so one pane counts once even when the host renders both an
outer testid container and an inner id container. Walking up from the
composer, a single match tags that ancestor; several matches (split panes
sharing an ancestor) only downgrade to a unique independent region that
contains this composer and exactly one chat area and is not owned by another
instance — otherwise the pane stays untagged.

Anchored quotes survive streaming/re-layout drift through a four-level safe
fallback: (1) the original offset with quote+prefix+suffix, (2) a unique
full-context match anywhere in the message, (3) a unique quote+prefix or
quote+suffix match (each side requires its saved context to be non-empty),
(4) the quote occurring exactly once in the whole message. A repeated quote
whose contexts all drifted is never mis-marked.

When no anchor matches (`chat-scroll-missing`) or attribution stays ambiguous
(`chat-scroll-ambiguous`), the client reports once per reason per instance
through `web.annotations.diagnostic`
(`{ reason, selectorCount, detail }` — structural facts only, never selected
text or message content). The host writes a Chinese warning into
`paseo plugin logs chat-annotations`. The manual-quote fallback stays
available regardless.

## UI verification gate

`npm test` now runs `test:unit` (the original `node --experimental-strip-types
--test tests/*.test.ts` suite) AND `verify:ui`, so every default test run
executes the real-browser gates. `npm run verify:ui` runs both real-browser
suites: `test:browser` (desktop web selection, annotation, attachment,
teardown, the four-level anchor drift regressions and the anchor-union /
diagnostic regressions) and `test:native-ui` (native React lifecycle with a
host double). `node scripts/release.mjs` runs the deterministic gates
(`typecheck`, `build:check`, `test`) and then any standalone UI gate that
`test` does not already invoke (`verify:ui` runs inside `npm test` here, so it
is never run twice). Normal releases must never skip gates. The only bypass
is the fleet-unified `--skip-checks` flag: it prints a loud red-bold console
warning and records the `[skip-checks]` audit marker in BOTH the release
commit and the annotated tag. Every release atomically fast-forwards `dev`,
`main` and the annotated tag in one `git update-ref --stdin` transaction; a
diverged `main` refuses the release without moving any ref. The old
repo-specific `CA_SKIP_UI_GATE=1` escape hatch was removed by the unified
release template.

The suites start headless Chromium; `CA_BROWSER_CHANNEL` pins an explicit
Playwright channel, otherwise the bundled Chromium is used with a fallback to
the system `msedge`. Screenshots and `browser-results.json` are written to the
system temp directory by default so a gate run never dirties the repository;
set `CA_EVIDENCE_DIR=docs/evidence` to write them into the repository instead.

## Archive draft protection (Paseo 0.22.0)

`workspace.archive.before` (added in 0.22.0) warns before a workspace archive
destroys unsent annotation drafts: the check counts unsent notes per workspace
(v2 drafts plus still-draft v1 notes; a scope's v2 file wins over its stale
legacy twin) and returns one warning when any exist. Any warning blocks a
non-forced archive until the user confirms; cleanup still runs only in
`agent.archive.after`, i.e. after the archive is confirmed. The check is
read-only and serialized with draft writes. On hosts older than 0.22.0 the
host-provided SDK rejects the unknown hook name; registration degrades to one
plugin-log warning and the plugin keeps loading (manifest floor `>=0.21.5`),
with the pre-0.22.0 archive behavior unchanged there.

## Managed install (`npm ci --omit=dev`)

This plugin declares no runtime dependencies: every SDK import
(`@getpaseo/plugin`, `/server`, `/client`, `/client/ui`) is host-externalized,
and the host compiler's type scan exempts those specifiers. Verified on Paseo
0.22.0 (dispatch 34-S2 addendum): a temp copy installed with
`npm ci --omit=dev` (empty `node_modules`) compiles through the real host
`compileDirectoryPlugin`, and both bundles are byte-identical to the dev
compile. The fleet-wide `zod-aot` production pin that connector plugins need
(their bundled `@getpaseo/client` 0.22.0 type chain reaches
`protocol/ws-outbound.aot.d.ts` → `zod-aot`) is therefore NOT required here;
do not add it unless a future change introduces a non-externalized
`@getpaseo/client`/`protocol` runtime import.

## Upgrade check

Run these steps after any Paseo upgrade:

1. Update `@getpaseo/plugin` in `package.json` to the installed client version.
2. Run `npm install`.
3. Run `npm run typecheck`.
4. Run `npm test` (unit suite plus the real browser and native UI gates).
5. Optionally run `npm run verify:ui` alone to re-run just the UI E2E suites.
6. Reinstall/reload the plugin through the master-controlled release flow.
7. On desktop Web and Electron, verify selection → annotation → attachment →
   send (with and without body text), external attachment removal, and reload
   restore.
8. On iOS and Android, verify the native selection menu shows “批注” on a
   completed message and a selected fragment creates an annotation; verify the
   message-level annotation entry, streaming skip, the pill manager, and the
   Command Center manual fallback. If the selection menu item is missing after
   an upgrade, check the plugin log for the one-shot degradation warning and
   inspect `client/native-selection-menu.ts` against the new client's private
   shapes; the fallback entries must keep working regardless.
9. On desktop Web, check `paseo plugin logs chat-annotations` after a host
   upgrade: a `Web 端诊断` warning means the chat scroll anchors changed;
   verify the union selector in `client/web.ts` against the new DOM.
