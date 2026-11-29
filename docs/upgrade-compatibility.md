# Upgrade compatibility

The selection-menu integration in the official clients is a private runtime surface. The plugin SDK does not expose selected text or custom edit-menu items, so no plugin can guarantee that this private surface will remain unchanged across every future client release.

The manifest supports Paseo `>=0.15.0`. This makes the current client version the minimum and keeps every newer client version eligible up to the point where a future incompatible contract requires an explicit upper bound.

The plugin therefore uses three layers:

1. Keep storage, RPC contracts, composer pills, screens, and timeline renderers on public Paseo plugin APIs.
2. Detect Markdown selection hosts at runtime and patch every text segment that advertises `contextMenuItems`.
3. Keep the composer pill hidden whenever the annotation draft count is zero. The Command Center item "手动添加批注" remains available as the stable fallback when a future client changes the private Markdown selection surface.

The fallback does not depend on Markdown internals. The user can paste the selected quote, add a question, and send it through the existing annotation store and original composer callback.

## Upgrade check

Run these steps after any Paseo upgrade:

1. Update `@getpaseo/plugin` in `package.json` to the installed client version.
2. Run `npm install`.
3. Run `npm run typecheck`.
4. Run `npm test`.
5. Run `npm run test:native-ui`.
6. Run `npm run test:browser`.
7. Run `paseo plugin reload chat-annotations`.
8. Confirm `paseo plugin ls chat-annotations --json` reports `running`.
9. On iOS and Android, verify both the native selection menu and the Command Center manual fallback.
10. Check `paseo plugin logs chat-annotations --json` for `selection-item-pressed`.
11. Confirm the composer pill is absent at zero annotations and appears after the first annotation is saved.

Do not make the empty composer pill visible as an upgrade fallback. Keep the manual fallback in the Command Center so zero-annotation UI remains clean.
