# Screenshot Studio

A Chrome extension (Manifest V3) for capturing screenshots of web pages.

## Capture modes

| Mode | Shortcut | What it does |
| --- | --- | --- |
| **Visible area** | `Alt+Shift+V` | Captures exactly what is on screen. |
| **Full page** | `Alt+Shift+F` | Scrolls the page and stitches the tiles into one tall image. Sticky/fixed headers are hidden after the first tile so they aren't repeated. |
| **Selected area** | `Alt+Shift+A` | Drag a rectangle over the page; crosshairs and a live size readout follow the pointer. |
| **Element** | — | Hover to highlight a DOM element, click to capture it. `↑` selects the parent, `↓` the first child, `Enter` captures, `Esc` cancels. Elements taller than the viewport are scrolled and stitched. |

Every mode honours the settings in the popup:

- **Format** — PNG, JPEG, or WebP (with a quality slider for the lossy formats)
- **Resolution** — retina (device pixels, the default) or 1× CSS pixels
- **Delay** — 0/1/3/5 s before capturing, for opening menus and hover states
- **After capture** — open the preview tab, or save straight to Downloads
- **Hide sticky headers** while scrolling a full page

## Preview tab

Captures open in a viewer page where you can **Download** (`⌘S`), **Copy** to the clipboard (`⌘C`, re-encoded to PNG since that's all Chrome's clipboard takes), **Open raw** in a new tab, or **Delete**. The popup lists the five most recent captures.

The twelve most recent captures are kept in IndexedDB and pruned automatically.

## Install

1. Open `chrome://extensions`
2. Turn on **Developer mode** (top right)
3. Click **Load unpacked** and pick this folder

Chrome ignores the `--load-extension` command-line flag when remote debugging is
on; to script it, use the CDP `Extensions.loadUnpacked` command instead.

## How it works

`chrome.tabs.captureVisibleTab` can only photograph the visible viewport, so
everything else is built on top of it:

- **background.js** — the service worker. Orchestrates capture, injects the page
  helpers (`pageMetrics`, `pagePrepare`, `pageScrollTo`, `pageHideSticky`,
  `pageRestore`), paces `captureVisibleTab` around its 2-calls-per-second quota,
  and stores results.
- **lib/imaging.js** — `OffscreenCanvas` composition: stitching scrolled tiles,
  cropping regions, and downscaling anything past Chrome's 16384 px canvas limit.
- **lib/store.js** — IndexedDB. Captures are handed to the viewer through it
  because `chrome.runtime` messages are JSON-serialized, which would destroy a Blob.
- **content/overlay.js** — the selection UI, rendered in a shadow root so page CSS
  can't reach it.

Permissions are `activeTab`, `scripting`, `storage`, and `downloads` — there is no
standing host permission, so the extension can only touch a tab after you invoke it
from the toolbar button or a keyboard shortcut.

## Known limits

- Chrome blocks extensions on `chrome://` pages, the Web Store, and other
  extensions' pages; those report a friendly error instead of failing silently.
- Full-page capture cannot photograph content inside independently scrolling
  containers below the fold — only the document scroller is driven.
- Multi-screen captures need the window on screen. Chrome stops painting an
  occluded or backgrounded tab, so a scrolled tile would come back as the
  previous frame; the capture aborts with a message instead of stitching a
  silently wrong image. Switching tabs mid-capture aborts for the same reason.
- Pages that lazy-load on scroll are captured as they render during the scroll
  pass; very slow loaders may need a longer settle time.
