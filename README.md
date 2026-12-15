# Recall NCLEX Study

A client-side-only flashcard and spaced-repetition study PWA built with native HTML, CSS, and JavaScript ES modules. No build step, backend, or external runtime assets are required.

## Files

- `index.html` — app views, forms, and dialogs
- `styles.css` — responsive light/dark interface
- `app.js` — UI, study sessions, editing, import, and export
- `db.js` — IndexedDB storage and transactions
- `scheduler.js` — spaced-repetition scheduling and daily queue limits
- `formats.js` — delimited-text parsing, cloze rendering, and CSV export helpers
- `anki.js` — Anki package (`.apkg`) parsing
- `vendor/` — locally bundled archive, Zstandard, and SQLite readers for offline `.apkg` imports
- `manifest.json` — installable PWA metadata
- `sw.js` — offline app-shell cache; increment `CACHE_VERSION` after static asset updates
- `icons/icon.svg` — app icon

## Run or host

Serve this folder as static files over HTTPS, or use `http://localhost` for local testing. Service workers and PWA installation are not available from a `file://` URL. There is no build or install step.

## Local data and backups

Decks, cards, review history, and preferences are stored in this browser's IndexedDB. Decks can be nested by choosing a parent in deck settings or using the “Subdeck” action in the deck tree. Deleting a deck requires confirmation and permanently removes its subdecks, cards, and associated review history. Cards appear under their deck and can be dragged onto another deck; dropping before or after a card reorders it, and arrow buttons provide a touch-friendly alternative. The new-card study queue follows the order within each deck; scheduled reviews retain due-date priority. Cloze and image-occlusion cards from the same note move and reorder together with their review history. Studying or filtering a parent includes all of its descendants, and daily limits apply through the hierarchy. The full JSON backup preserves parent-child relationships and embedded image-occlusion images; CSV exports text card fields and can be re-imported as a new set of cards. Import `.apkg` packages directly to preserve their deck/subdeck hierarchy, cloze deletions, and image-occlusion images and masks; default-deck cards go into the selected import target (or a new “Default” deck). The app supports both older Anki packages and current packages with Zstandard-compressed collections and media. The `.apkg` readers are bundled locally so importing works offline. Anki text imports accept tab, comma, semicolon, or pipe separators, common `#` metadata lines, HTML-formatted fields, and cloze syntax (`{{c1::answer}}`), including rendered Anki cloze spans. Each distinct cloze number creates its own review card. Scripts and image-occlusion controls are stripped; text-only Anki exports do not include image-occlusion media, so rows without importable text are skipped with a notice.

To author a cloze card, choose "Cloze deletion", select text in the prompt, optionally enter a hint, and click "Convert selection to cloze".

To author image-occlusion cards, choose "Image occlusion", add an image, and draw boxes over the areas to hide. By default, each box becomes a separate card; choose "Hide all boxes and guess once" to make one card that hides every box together. The prompt, shared answer, and individual box answers are optional. Rationale, safety-check, and tag fields are hidden for every question type. Combining existing cards requires confirmation because extra cards and their review history are removed; the edited card keeps its schedule. Uploaded images are resized and stored locally in IndexedDB. JSON backups retain the image data; CSV cannot include image data.

The Study setup includes a checkbox to randomize card order; this preference is saved locally and shuffles the full session queue each time it starts when enabled.

No sample decks or cards are added on launch. Existing installations automatically remove unchanged built-in sample cards and empty built-in sample decks; user-added or modified content is preserved. "Clear all cards" removes cards and review history but leaves decks and settings intact.
