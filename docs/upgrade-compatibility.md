# Upgrade compatibility

v0.2.0 is built entirely on public Paseo plugin APIs: `addAttachmentSource`,
`addComposerPillItem`, `useComposers` / `client.composers`, timeline
transformer/renderer, and `@getpaseo/plugin/client/ui`. The v0.1.x private
surfaces (React Fiber traversal, internal hook state, `sendAgentMessage`
hijacking, native `contextMenuItems` injection, DOM polling) are removed.

The manifest requires Paseo `>=0.20.3`, the release whose attachment contract
was verified against the installed client and daemon:

- Running sessions accept an empty prompt when attachments are present; the
  send button and Enter both use the official submit path.
- Plugin attachments travel as `plugin_resource`, are converted to
  `{ type: "text", text: item.text }` for the model, and render as removable
  pills in the composer and as attachment labels in chat history.
- `composers({ agentId })` resolves the composer even when its tab is not
  focused, so selection menus outside the composer can attach.

Web selection reading still uses DOM APIs (guarded, web-only file) because the
SDK exposes no selected-text API; it relies on the stable `data-message-id` /
`data-history-row-id` row attributes and tags panes from public pill props.
If a future client changes those attributes, selection attribution degrades
to "no annotation menu" rather than misattributing quotes.

## Upgrade check

Run these steps after any Paseo upgrade:

1. Update `@getpaseo/plugin` in `package.json` to the installed client version.
2. Run `npm install`.
3. Run `npm run typecheck`.
4. Run `npm test`.
5. Run `npm run test:native-ui`.
6. Run `npm run test:browser`.
7. Reinstall/reload the plugin through the master-controlled release flow.
8. On desktop Web and Electron, verify selection → annotation → attachment →
   send (with and without body text), external attachment removal, and reload
   restore.
9. On iOS and Android, verify the message-level annotation entry, streaming
   skip, the pill manager, and the Command Center manual fallback.
