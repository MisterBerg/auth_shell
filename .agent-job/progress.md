# Show full URL tooltip on hover in Links module

## Request
In the Links module, show each link's full URL as a tooltip when hovering over the link (outside edit mode). Clarifications: only the Links module (modules/links) changes; no change to how links are stored.

## Requirements
- [x] Outside edit mode, hovering a link shows its full URL as a tooltip — `modules/links/src/index.tsx`: the view-mode `<a>` now has `title={normalizeUrl(link.url)}`, the same full URL used as the `href` (includes the `https://` prefix that is added when the stored URL has no scheme)
- [x] Only modules/links changes; link storage unchanged — diff touches only `modules/links/src/index.tsx` (plus this progress file); config/data format untouched

## Wiring
- [x] Agent-facing docs and skills updated — not needed: purely a hover/display change; no new agent-operable behavior or data format change, and modules/links has no instructions file

## Decisions and assumptions
- Tooltip uses the native `title` attribute (consistent with existing edit-mode tooltips in the module) rather than a custom tooltip component.
- Tooltip shows the normalized URL (the actual link target, e.g. `https://example.com` for stored `example.com`), since that's the full URL the link opens.
- Edit-mode tooltip (`text — url`) left as-is.

## Latest check results
`npm run build --workspace=modules/links` passes.

## Next step
done
