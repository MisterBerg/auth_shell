# Rename browser tab to Jeffspace and add Jeffspace favicon

## Request
Change the browser tab title from 'Jeffspace Loader' to 'Jeffspace' and replace the Vite logo favicon with a simple Jeffspace icon.

Clarifications
- This is a change to the app UI/browser metadata, not a data or organizer task.
- Update the document/tab title so the browser tab shows 'Jeffspace' instead of 'Jeffspace Loader'.
- Replace the default Vite favicon/logo with a simple Jeffspace-branded icon.
- Working means the app loads with the new tab title and favicon everywhere it is used in the browser.

## Requirements
- [x] Browser tab title shows 'Jeffspace' instead of 'Jeffspace Loader' — `apps/shell/index.html` `<title>Jeffspace</title>`; verified in built `apps/shell/dist/index.html`. No runtime code sets `document.title` for the shell (only module popups/sessions set their own titles, unchanged).
- [x] Vite logo favicon replaced with a simple Jeffspace icon — new `apps/shell/public/jeffspace-icon.svg` (indigo-to-sky rounded square with a white "J"), linked from `apps/shell/index.html`; `apps/shell/public/vite.svg` deleted. Built `dist/` contains `jeffspace-icon.svg` and no `vite.svg`.
- [x] Applies everywhere the app is loaded in the browser — the shell `index.html` is the only HTML entry in the repo (grep found no other `vite.svg` or "Jeffspace Loader" references in HTML/TS); all modules render inside it.

## Wiring
- [x] Agent-facing docs and skills updated — not needed: no module behavior or chat-agent skills change; this is static shell metadata.
- [x] Shell upload handles the new asset — the shell upload script already uploads all of `dist/` and maps `.svg` to `image/svg+xml`. A new filename was used because non-index assets are cached `immutable` for a year, so reusing `/vite.svg` would leave browsers showing the old icon.

## Decisions and assumptions
- Used an SVG favicon only (modern browsers support it); no PNG/ICO fallbacks or manifest, keeping it "simple" as requested.
- Named the icon `jeffspace-icon.svg` rather than overwriting `vite.svg` to avoid stale CloudFront/browser caches.
- Left `PROJECT_CONTEXT.md`'s "Jeffspace Loader" project name alone: the request is about the browser tab, not repo docs.

## Latest check results
`npm run build --workspace=apps/shell` succeeded; dist/index.html has `<title>Jeffspace</title>` and the `/jeffspace-icon.svg` link. Icon rendered via Quick Look and looks correct.

## Next step
done
