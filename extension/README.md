# StackMinder Chrome extension

Catches errors in Lovable, Bolt and Replit previews. If you fixed the same error before (in any project, with any tool), a card in the editor shows the fix, with one tap to put it in the AI chat. When the AI fixes something new and the error stays away, the extension saves what fixed it.

## Install (until it is in the Chrome Web Store)

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Tap **Load unpacked** and pick this `extension/` folder.
3. Open StackMinder, go to **Setup > Chrome extension** (`/#/extension`) and tap **Connect this browser**.

Chrome on a computer only: extensions do not run on iPad or phones.

## How it decides a fix worked

- An error is seen in the preview. You (or a "Put fix in chat" tap) ask the AI for a change.
- The preview reloads or hot-updates, and the same error does not come back for 20 seconds.
- Saved **automatically** when it is clear: a build-error overlay cleared, or an error that kept happening stopped. Otherwise a card asks "Looks fixed. Save what fixed it?" with the AI's reply filled in.
- If you used a remembered fix, it is counted as "worked" instead of saved twice.

## Privacy

Only the error text, your last request to the AI and its reply are sent, and only when there is an error. The server removes secrets before saving. Code is never read. Published sites (`*.lovable.app` that are not previews, `*.replit.app`) are left alone.

## Files

| File | What it does |
|---|---|
| `preview-hook.js` | Runs inside the preview page: uncaught errors, rejected promises, `console.error`, failed API calls, Vite/Next.js error overlays, hot updates |
| `preview.js` | Passes those to the service worker |
| `editor.js` | On the editor page: notes your request and the AI's reply; "Put fix in chat" |
| `ui.js` | The card in the corner (closed shadow root) |
| `background.js` | Looks errors up (`/ext/lookup`), saves fixes (`/ext/fixes`, `/ext/outcome`) |
| `connect.js` | On the StackMinder dashboard: receives the key from "Connect this browser" |
| `lib/core.js` | Logic with no browser APIs (tested in `tests/extension.test.ts`) |

`npm run extension:pack` makes `dist/stackminder-extension.zip` for the Chrome Web Store. `npm run test:extension` runs it in real Chromium against fake Lovable pages (needs port 443).

NEEDS LIVE CHECK: the chat-reading in `editor.js` is generic (it reads the text that appears after you send). Check it on real Lovable, Bolt and Replit pages.
