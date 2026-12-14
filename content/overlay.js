// Selection overlay for "area" and "element" capture modes.
// Injected on demand; guards against double injection.
(() => {
  if (window.__ssOverlay) return;

  const STYLE = `
    :host { all: initial; pointer-events: none; }
    .layer {
      position: fixed; inset: 0; z-index: 2147483647; pointer-events: none;
      font: 500 12px/1.35 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    .backdrop { position: fixed; inset: 0; background: rgba(17, 24, 39, .38); }
    .cross { position: fixed; background: rgba(255, 255, 255, .55); }
    .cross.v { top: 0; bottom: 0; width: 1px; }
    .cross.h { left: 0; right: 0; height: 1px; }
    .sel {
      position: fixed; outline: 1px solid #5aa2ff;
      background: rgba(90, 162, 255, .10);
      box-shadow: 0 0 0 100vmax rgba(17, 24, 39, .38);
    }
    .sel.element { box-shadow: 0 0 0 100vmax rgba(17, 24, 39, .28); outline-width: 2px; }
    .chip {
      position: fixed; padding: 4px 8px; border-radius: 6px; color: #fff;
      background: rgba(17, 24, 39, .92); white-space: nowrap;
      box-shadow: 0 4px 14px rgba(0, 0, 0, .3);
    }
    .hint { left: 50%; top: 20px; transform: translateX(-50%); padding: 8px 14px; border-radius: 999px; }
    .hint b { color: #9dc4ff; font-weight: 600; }
    .hidden { display: none !important; }
  `;

  const XHTML_NS = 'http://www.w3.org/1999/xhtml';

  function makeEl(tag, className) {
    const el = document.createElementNS(XHTML_NS, tag);
    if (className) el.className = className;
    return el;
  }

  const host = makeEl('div');
  host.setAttribute('data-screenshot-studio-overlay', '');
  if (host.style) host.style.pointerEvents = 'none';
  // Closed shadow root keeps page JS out of the overlay DOM; adoptedStyleSheets
  // and programmatic DOM creation avoid style-src CSP and Trusted Types errors.
  const root = host.attachShadow({ mode: 'closed' });
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(STYLE);
  root.adoptedStyleSheets = [sheet];

  const ui = {
    layer: makeEl('div', 'layer hidden'),
    backdrop: makeEl('div', 'backdrop'),
    vline: makeEl('div', 'cross v hidden'),
    hline: makeEl('div', 'cross h hidden'),
    sel: makeEl('div', 'sel hidden'),
    size: makeEl('div', 'chip size hidden'),
    hint: makeEl('div', 'chip hint')
  };
  ui.layer.append(ui.backdrop, ui.vline, ui.hline, ui.sel, ui.size, ui.hint);
  root.appendChild(ui.layer);

  const state = {
    active: false,
    mode: null,
    dragging: false,
    start: null,
    target: null,
    pendingPoint: null,
    moveRaf: 0,
    scrollRaf: 0
  };

  function show(el, visible) { el.classList.toggle('hidden', !visible); }

  function setHint(parts) {
    ui.hint.textContent = '';
    for (const part of parts) {
      if (typeof part === 'string') {
        ui.hint.appendChild(document.createTextNode(part));
      } else {
        const b = makeEl('b');
        b.textContent = part.bold;
        ui.hint.appendChild(b);
      }
    }
  }

  function place(el, r) {
    el.style.left = `${r.x}px`;
    el.style.top = `${r.y}px`;
    el.style.width = `${r.width}px`;
    el.style.height = `${r.height}px`;
  }

  function placeChip(el, r) {
    const below = r.y + r.height + 28 < window.innerHeight;
    el.style.left = `${Math.max(4, Math.min(r.x, window.innerWidth - 120))}px`;
    el.style.top = `${below ? r.y + r.height + 6 : Math.max(4, r.y - 26)}px`;
  }

  function rectFromPoints(a, b) {
    const x = Math.max(0, Math.min(a.x, b.x));
    const y = Math.max(0, Math.min(a.y, b.y));
    return {
      x,
      y,
      width: Math.min(Math.abs(a.x - b.x), window.innerWidth - x),
      height: Math.min(Math.abs(a.y - b.y), window.innerHeight - y)
    };
  }

  function describe(el) {
    const name = el.tagName.toLowerCase();
    const rawId = el.getAttribute('id');
    const id = rawId ? `#${rawId}` : '';
    const cls = typeof el.className === 'string' && el.className.trim()
      ? `.${el.className.trim().split(/\s+/).slice(0, 2).join('.')}`
      : '';
    return `${name}${id}${cls}`;
  }

  function elementAt(x, y) {
    const el = document.elementFromPoint(x, y);
    return el && el !== document.documentElement && el !== host ? el : null;
  }

  function highlight(el, force = false) {
    if (!force && el === state.target) return;
    state.target = el;
    if (!el || !el.isConnected) {
      state.target = null;
      show(ui.sel, false);
      show(ui.size, false);
      show(ui.backdrop, true);
      return;
    }
    const r = el.getBoundingClientRect();
    const box = { x: r.left, y: r.top, width: r.width, height: r.height };
    show(ui.backdrop, false);
    place(ui.sel, box);
    show(ui.sel, true);
    ui.size.textContent = `${describe(el)} · ${Math.round(r.width)} × ${Math.round(r.height)}`;
    placeChip(ui.size, box);
    show(ui.size, true);
  }

  function resetDrag() {
    state.dragging = false;
    state.start = null;
    show(ui.backdrop, true);
    show(ui.sel, false);
    show(ui.size, false);
    show(ui.vline, true);
    show(ui.hline, true);
  }

  function flushMove() {
    state.moveRaf = 0;
    const pt = state.pendingPoint;
    state.pendingPoint = null;
    if (!state.active || !pt) return;
    if (state.mode === 'element') {
      highlight(elementAt(pt.x, pt.y));
      return;
    }
    if (!state.dragging) {
      ui.vline.style.left = `${pt.x}px`;
      ui.hline.style.top = `${pt.y}px`;
      return;
    }
    const r = rectFromPoints(state.start, pt);
    place(ui.sel, r);
    ui.size.textContent = `${Math.round(r.width)} × ${Math.round(r.height)}`;
    placeChip(ui.size, r);
  }

  function onMouseMove(e) {
    if (!e.isTrusted) return;
    state.pendingPoint = { x: e.clientX, y: e.clientY };
    if (!state.moveRaf) state.moveRaf = requestAnimationFrame(flushMove);
  }

  function onScroll() {
    if (!state.active || state.mode !== 'element' || !state.target || state.scrollRaf) return;
    state.scrollRaf = requestAnimationFrame(() => {
      state.scrollRaf = 0;
      if (state.active && state.mode === 'element' && state.target) highlight(state.target, true);
    });
  }

  function onMouseDown(e) {
    if (!e.isTrusted) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    if (state.mode !== 'area' || e.button !== 0) return;
    state.dragging = true;
    state.start = { x: e.clientX, y: e.clientY };
    show(ui.backdrop, false);
    show(ui.vline, false);
    show(ui.hline, false);
    place(ui.sel, { x: e.clientX, y: e.clientY, width: 0, height: 0 });
    show(ui.sel, true);
    show(ui.size, true);
  }

  // Swallow the click event that fires immediately after mouseup when picking an
  // element so clicking a link or submit button never navigates the page.
  function swallowNextClick() {
    const handler = (ev) => {
      if (!ev.isTrusted) return;
      ev.preventDefault();
      ev.stopPropagation();
      ev.stopImmediatePropagation();
      cleanup();
    };
    const cleanup = () => {
      window.removeEventListener('click', handler, true);
      clearTimeout(timer);
    };
    const timer = setTimeout(cleanup, 400);
    window.addEventListener('click', handler, true);
  }

  function onMouseUp(e) {
    if (!e.isTrusted) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    if (state.mode === 'element') {
      if (e.button === 0 && state.target && capture(state.target)) {
        swallowNextClick();
      }
      return;
    }
    if (!state.dragging || e.button !== 0) return;
    const start = state.start;
    state.dragging = false;
    state.start = null;
    const r = rectFromPoints(start, { x: e.clientX, y: e.clientY });
    if (r.width < 5 || r.height < 5) {
      resetDrag();
      return;
    }
    swallowNextClick();
    finish({ mode: 'area', viewportRect: r, needsScroll: false });
  }

  function onBlur() {
    if (state.active && state.dragging) resetDrag();
  }

  function onKeyDown(e) {
    if (!e.isTrusted) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      teardown();
      chrome.runtime.sendMessage({ type: 'ss-cancel' }).catch(() => {});
      return;
    }
    if (state.mode !== 'element' || !state.target) return;
    if (e.key === 'ArrowUp' && state.target.parentElement) {
      e.preventDefault();
      e.stopPropagation();
      highlight(state.target.parentElement);
    } else if (e.key === 'ArrowDown' && state.target.firstElementChild) {
      e.preventDefault();
      e.stopPropagation();
      highlight(state.target.firstElementChild);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      capture(state.target);
    }
  }

  // Stop pointerdown/pointerup from reaching page handlers (so menus/popovers
  // don't dismiss on pointerdown) without calling preventDefault(), allowing
  // compatibility mousedown/mouseup events to still fire for our overlay.
  function onPointerBlock(e) {
    if (!e.isTrusted) return;
    e.stopPropagation();
    e.stopImmediatePropagation();
  }

  function onClick(e) {
    if (!e.isTrusted) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
  }

  function onContextMenu(e) {
    if (!e.isTrusted) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
  }

  function capture(el) {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const inView = r.top >= 0 && r.left >= 0 &&
      r.bottom <= window.innerHeight && r.right <= window.innerWidth;
    if (inView) {
      finish({
        mode: 'element',
        viewportRect: { x: r.left, y: r.top, width: r.width, height: r.height },
        needsScroll: false
      });
      return true;
    }
    el.setAttribute('data-ss-capture-target', '');
    finish({
      mode: 'element',
      pageRect: {
        x: r.left + window.scrollX,
        y: r.top + window.scrollY,
        width: r.width,
        height: r.height
      },
      needsScroll: true
    });
    return true;
  }

  function finish(payload) {
    teardown();
    let sent = false;
    const send = () => {
      if (sent) return;
      sent = true;
      chrome.runtime.sendMessage({ type: 'ss-selection', ...payload }).catch(() => {});
    };
    // Let the browser paint one frame without the overlay before capturing.
    // rAF is paused while the window is occluded, so a timer backs it up.
    requestAnimationFrame(() => requestAnimationFrame(send));
    setTimeout(send, 300);
  }

  function teardown() {
    state.active = false;
    state.dragging = false;
    state.start = null;
    state.target = null;
    state.pendingPoint = null;
    if (state.moveRaf) { cancelAnimationFrame(state.moveRaf); state.moveRaf = 0; }
    if (state.scrollRaf) { cancelAnimationFrame(state.scrollRaf); state.scrollRaf = 0; }
    show(ui.layer, false);
    host.remove();
    document.documentElement.classList.remove('ss-selecting', 'ss-picking');
    window.removeEventListener('pointerdown', onPointerBlock, true);
    window.removeEventListener('pointerup', onPointerBlock, true);
    window.removeEventListener('mousemove', onMouseMove, true);
    window.removeEventListener('mousedown', onMouseDown, true);
    window.removeEventListener('mouseup', onMouseUp, true);
    window.removeEventListener('click', onClick, true);
    window.removeEventListener('contextmenu', onContextMenu, true);
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('blur', onBlur);
    window.removeEventListener('scroll', onScroll, true);
  }

  function start(mode) {
    if (state.active) teardown();
    state.active = true;
    state.mode = mode;
    if (!host.isConnected) document.documentElement.appendChild(host);
    document.documentElement.classList.add(mode === 'area' ? 'ss-selecting' : 'ss-picking');
    ui.sel.classList.toggle('element', mode === 'element');
    show(ui.layer, true);
    show(ui.backdrop, true);
    show(ui.sel, false);
    show(ui.size, false);
    show(ui.vline, mode === 'area');
    show(ui.hline, mode === 'area');
    setHint(
      mode === 'area'
        ? ['Drag to select an area · ', { bold: 'Esc' }, ' to cancel']
        : ['Click an element · ', { bold: '↑' }, ' parent · ', { bold: '↓' }, ' child · ', { bold: 'Esc' }, ' to cancel']
    );
    window.addEventListener('pointerdown', onPointerBlock, true);
    window.addEventListener('pointerup', onPointerBlock, true);
    window.addEventListener('mousemove', onMouseMove, true);
    window.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('mouseup', onMouseUp, true);
    window.addEventListener('click', onClick, true);
    window.addEventListener('contextmenu', onContextMenu, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', onBlur);
    window.addEventListener('scroll', onScroll, { capture: true, passive: true });
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg && msg.type === 'ss-start') {
      start(msg.mode);
      sendResponse({ ok: true });
    }
    return false;
  });

  window.__ssOverlay = { start, teardown };
})();
