// Selection overlay for "area" and "element" capture modes.
// Injected on demand; guards against double injection.
(() => {
  if (window.__ssOverlay) return;

  const STYLE = `
    :host { all: initial; }
    .layer {
      position: fixed; inset: 0; z-index: 2147483647;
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

  const host = document.createElement('div');
  host.setAttribute('data-screenshot-studio-overlay', '');
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
    <style>${STYLE}</style>
    <div class="layer hidden">
      <div class="backdrop"></div>
      <div class="cross v hidden"></div>
      <div class="cross h hidden"></div>
      <div class="sel hidden"></div>
      <div class="chip size hidden"></div>
      <div class="chip hint"></div>
    </div>
  `;
  const $ = (sel) => root.querySelector(sel);
  const ui = {
    layer: $('.layer'),
    backdrop: $('.backdrop'),
    vline: $('.cross.v'),
    hline: $('.cross.h'),
    sel: $('.sel'),
    size: $('.chip.size'),
    hint: $('.chip.hint')
  };

  const state = { active: false, mode: null, dragging: false, start: null, target: null };

  function show(el, visible) { el.classList.toggle('hidden', !visible); }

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
    const id = el.id ? `#${el.id}` : '';
    const cls = typeof el.className === 'string' && el.className.trim()
      ? `.${el.className.trim().split(/\s+/).slice(0, 2).join('.')}`
      : '';
    return `${name}${id}${cls}`;
  }

  function elementAt(x, y) {
    host.style.pointerEvents = 'none';
    const el = document.elementFromPoint(x, y);
    host.style.pointerEvents = '';
    return el && el !== document.documentElement && el !== host ? el : null;
  }

  function highlight(el) {
    state.target = el;
    if (!el) { show(ui.sel, false); show(ui.size, false); return; }
    const r = el.getBoundingClientRect();
    const box = { x: r.left, y: r.top, width: r.width, height: r.height };
    place(ui.sel, box);
    show(ui.sel, true);
    ui.size.textContent = `${describe(el)} · ${Math.round(r.width)} × ${Math.round(r.height)}`;
    placeChip(ui.size, box);
    show(ui.size, true);
  }

  function onMouseMove(e) {
    if (state.mode === 'element') { highlight(elementAt(e.clientX, e.clientY)); return; }
    if (!state.dragging) {
      ui.vline.style.left = `${e.clientX}px`;
      ui.hline.style.top = `${e.clientY}px`;
      return;
    }
    const r = rectFromPoints(state.start, { x: e.clientX, y: e.clientY });
    place(ui.sel, r);
    ui.size.textContent = `${Math.round(r.width)} × ${Math.round(r.height)}`;
    placeChip(ui.size, r);
  }

  function onMouseDown(e) {
    if (state.mode !== 'area' || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    state.dragging = true;
    state.start = { x: e.clientX, y: e.clientY };
    show(ui.backdrop, false);
    show(ui.vline, false);
    show(ui.hline, false);
    place(ui.sel, { x: e.clientX, y: e.clientY, width: 0, height: 0 });
    show(ui.sel, true);
    show(ui.size, true);
  }

  function onMouseUp(e) {
    e.preventDefault();
    e.stopPropagation();
    if (state.mode === 'element') {
      if (state.target) capture(state.target);
      return;
    }
    if (!state.dragging) return;
    state.dragging = false;
    const r = rectFromPoints(state.start, { x: e.clientX, y: e.clientY });
    if (r.width < 5 || r.height < 5) {
      show(ui.backdrop, true);
      show(ui.sel, false);
      show(ui.size, false);
      show(ui.vline, true);
      show(ui.hline, true);
      return;
    }
    finish({ mode: 'area', viewportRect: r, needsScroll: false });
  }

  function onKeyDown(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      teardown();
      chrome.runtime.sendMessage({ type: 'ss-cancel' });
      return;
    }
    if (state.mode !== 'element' || !state.target) return;
    if (e.key === 'ArrowUp' && state.target.parentElement) {
      e.preventDefault();
      highlight(state.target.parentElement);
    } else if (e.key === 'ArrowDown' && state.target.firstElementChild) {
      e.preventDefault();
      highlight(state.target.firstElementChild);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      capture(state.target);
    }
  }

  function onClick(e) {
    // Swallow the click that ends an element pick so the page does not navigate.
    e.preventDefault();
    e.stopPropagation();
  }

  function capture(el) {
    const r = el.getBoundingClientRect();
    const inView = r.top >= 0 && r.left >= 0 &&
      r.bottom <= window.innerHeight && r.right <= window.innerWidth;
    if (inView) {
      finish({
        mode: 'element',
        viewportRect: { x: r.left, y: r.top, width: r.width, height: r.height },
        needsScroll: false
      });
      return;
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
  }

  function finish(payload) {
    teardown();
    let sent = false;
    const send = () => {
      if (sent) return;
      sent = true;
      chrome.runtime.sendMessage({ type: 'ss-selection', ...payload });
    };
    // Let the browser paint one frame without the overlay before capturing.
    // rAF is paused while the window is occluded, so a timer backs it up.
    requestAnimationFrame(() => requestAnimationFrame(send));
    setTimeout(send, 300);
  }

  function teardown() {
    state.active = false;
    state.dragging = false;
    state.target = null;
    show(ui.layer, false);
    host.remove();
    document.documentElement.classList.remove('ss-selecting', 'ss-picking');
    window.removeEventListener('mousemove', onMouseMove, true);
    window.removeEventListener('mousedown', onMouseDown, true);
    window.removeEventListener('mouseup', onMouseUp, true);
    window.removeEventListener('click', onClick, true);
    window.removeEventListener('keydown', onKeyDown, true);
  }

  function start(mode) {
    if (state.active) teardown();
    state.active = true;
    state.mode = mode;
    if (!host.isConnected) document.documentElement.appendChild(host);
    document.documentElement.classList.add(mode === 'area' ? 'ss-selecting' : 'ss-picking');
    show(ui.layer, true);
    show(ui.backdrop, true);
    show(ui.sel, false);
    show(ui.size, false);
    show(ui.vline, mode === 'area');
    show(ui.hline, mode === 'area');
    ui.hint.innerHTML = mode === 'area'
      ? 'Drag to select an area · <b>Esc</b> to cancel'
      : 'Click an element · <b>↑</b> parent · <b>↓</b> child · <b>Esc</b> to cancel';
    window.addEventListener('mousemove', onMouseMove, true);
    window.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('mouseup', onMouseUp, true);
    window.addEventListener('click', onClick, true);
    window.addEventListener('keydown', onKeyDown, true);
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === 'ss-start') {
      start(msg.mode);
      sendResponse({ ok: true });
    }
    return false;
  });

  window.__ssOverlay = { start, teardown };
})();
