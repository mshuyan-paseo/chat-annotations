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

The manifest requires Paseo `>=0.21.2`, the release whose attachment and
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

## UI verification gate

`npm run verify:ui` runs both real-browser suites: `test:browser` (desktop web
selection, annotation, attachment and teardown) and `test:native-ui` (native
React lifecycle with a host double). `node scripts/release.mjs` runs the
deterministic gates (`typecheck`, `build:check`, `test`) and then `verify:ui`
by default. Only an explicit `CA_SKIP_UI_GATE=1` skips the UI gate; the skip
prints a loud console warning and is recorded in the release commit and tag
message (`verify:ui SKIPPED (CA_SKIP_UI_GATE=1)`).

The suites start headless Chromium; `CA_BROWSER_CHANNEL` pins an explicit
Playwright channel, otherwise the bundled Chromium is used with a fallback to
the system `msedge`. Screenshots and `browser-results.json` are written to the
system temp directory by default so a gate run never dirties the repository;
set `CA_EVIDENCE_DIR=docs/evidence` to write them into the repository instead.

## Upgrade check

Run these steps after any Paseo upgrade:

1. Update `@getpaseo/plugin` in `package.json` to the installed client version.
2. Run `npm install`.
3. Run `npm run typecheck`.
4. Run `npm test`.
5. Run `npm run verify:ui` (browser and native UI E2E).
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
