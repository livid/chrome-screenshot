# Screenshot Studio

A Chrome extension (Manifest V3) for capturing screenshots of web pages, and for
recording the visible area as 60 fps video.

## Capture modes

| Mode | Shortcut | What it does |
| --- | --- | --- |
| **Visible area** | `Alt+Shift+V` | Captures exactly what is on screen. |
| **Full page** | `Alt+Shift+F` | Scrolls the page and stitches the tiles into one tall image. Sticky/fixed headers are hidden after the first tile so they aren't repeated. |
| **Selected area** | `Alt+Shift+A` | Drag a rectangle over the page; crosshairs and a live size readout follow the pointer. |
| **Element** | — | Hover to highlight a DOM element, click to capture it. `↑` selects the parent, `↓` the first child, `Enter` captures, `Esc` cancels. Elements taller than the viewport are scrolled and stitched. |
| **Record video** | `Alt+Shift+R` | Records the visible area as video at up to 60 fps. Press the shortcut (or the popup button) again to stop; the toolbar badge shows `REC` meanwhile. Closing the recorded tab also stops and saves. |

Every mode honours the settings in the popup:

- **Format** — PNG, JPEG, or WebP (with a quality slider for the lossy formats)
- **Resolution** — retina (device pixels, the default) or 1× CSS pixels
- **Delay** — 0/1/3/5 s before capturing, for opening menus and hover states
- **After capture** — open the preview tab, or save straight to Downloads
- **Hide sticky headers** while scrolling a full page
- **Video format** — MP4 (H.264) or WebM (VP9); **Frame rate** — 60 or 30 fps;
  **Record tab audio** — off by default. The Resolution setting applies to
  recordings too: retina records at device pixels, 1× at CSS pixels.

## Preview tab

Captures open in a viewer page where you can **Download** (`⌘S`), **Copy** to the clipboard (`⌘C`, re-encoded to PNG since that's all Chrome's clipboard takes), **Open raw** in a new tab, or **Delete**. Recordings play in the same page with the usual video controls; Copy is images-only. The popup lists the five most recent captures.

The twelve most recent captures are kept in IndexedDB and pruned automatically.
Recordings count toward that twelve and can be large (a minute of retina 60 fps
is on the order of 100 MB), so download what you want to keep.

## Install

1. Open `chrome://extensions`
2. Turn on **Developer mode** (top right)
3. Click **Load unpacked** and pick this folder

Chrome ignores the `--load-extension` command-line flag when remote debugging is
on; to script it, use the CDP `Extensions.loadUnpacked` command instead.
`node test/e2e.mjs` does exactly that: it loads the extension into a throwaway
profile, records an animated page via the keyboard shortcut (dispatched over
CDP, which counts as invoking the extension), checks the popup, viewer, and
tab-closed paths, and leaves the recorded files behind for `ffprobe`.

## How it works

`chrome.tabs.captureVisibleTab` can only photograph the visible viewport, so
everything else is built on top of it:

- **background.js** — the service worker. Orchestrates capture, injects the page
  helpers (`pageMetrics`, `pagePrepare`, `pageScrollTo`, `pageHideSticky`,
  `pageRestore`), paces `captureVisibleTab` around its 2-calls-per-second quota,
  and stores results. For recordings it asks `chrome.tabCapture` for a stream id,
  hands it to the offscreen document, and keeps the only state it needs (which tab,
  since when) in `chrome.storage.session` so it can be shut down mid-recording.
- **offscreen/recorder.js** — `captureVisibleTab` is capped at two shots a second,
  so video goes through tab capture instead. The service worker has no DOM, so
  this offscreen document turns the stream id into a `MediaStream`
  (`getUserMedia` with `chromeMediaSource: 'tab'`, `maxFrameRate` 60) and runs
  `MediaRecorder` on it, then stores the file and reports back. Output is MP4/H.264
  when `MediaRecorder` supports it (Chrome 126+), WebM/VP9 otherwise.
- **lib/imaging.js** — `OffscreenCanvas` composition: stitching scrolled tiles,
  cropping regions, and downscaling anything past Chrome's 16384 px canvas limit.
- **lib/store.js** — IndexedDB. Captures are handed to the viewer through it
  because `chrome.runtime` messages are JSON-serialized, which would destroy a Blob.
- **lib/filename.js** — download names, shared by the worker and the recorder.
- **content/overlay.js** — the selection UI, rendered in a shadow root so page CSS
  can't reach it.

Permissions are `activeTab`, `scripting`, `storage`, `downloads`, `tabCapture`, and
`offscreen` — there is no standing host permission, so the extension can only touch
or record a tab after you invoke it from the toolbar button or a keyboard shortcut.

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
- Recording covers the visible area only. 60 fps is a ceiling, not a guarantee:
  tab capture emits a frame when the page repaints, so a static page yields few
  frames and a 60 Hz display can never exceed 60. The output size is pinned when
  recording starts; resizing the window mid-recording scales the content into
  that frame.
- Chrome marks a tab that is being captured with a recording indicator, and the
  tab keeps rendering while you switch away from it, unlike screenshots.
- Recording tab audio silences the tab for you unless it is routed back out,
  which the recorder does through an `AudioContext`. Audio is off by default.
- `MediaRecorder` writes no duration header, so the viewer seeks past the end
  once to make Chrome compute it; other players may show the length only after
  scanning the file.
