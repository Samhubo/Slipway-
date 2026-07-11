/** Overlay injected into the user's dev server pages by the preview proxy.
 *  Click any element while the Lens is armed → describe the change → a card
 *  is created with the exact selector, component name, and source location. */
export const LENS_SCRIPT = `
(function () {
  if (window.__slipwayLens) return;
  window.__slipwayLens = true;

  let armed = false;

  const highlight = document.createElement('div');
  highlight.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483645;border:2px solid #2563eb;border-radius:4px;background:rgba(37,99,235,.08);display:none;transition:all .05s';
  document.documentElement.appendChild(highlight);

  const btn = document.createElement('button');
  btn.textContent = '\\u26f5 Lens';
  btn.style.cssText = 'position:fixed;bottom:16px;right:16px;z-index:2147483646;padding:8px 14px;border-radius:999px;border:1px solid #3f3f46;background:#18181b;color:#e4e4e7;font:13px system-ui;cursor:pointer;box-shadow:0 4px 12px rgba(0,0,0,.4)';
  btn.onclick = () => {
    armed = !armed;
    btn.style.background = armed ? '#2563eb' : '#18181b';
    highlight.style.display = 'none';
  };
  document.documentElement.appendChild(btn);

  function cssSelector(el) {
    if (el.id) return el.tagName.toLowerCase() + '#' + el.id;
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && parts.length < 5) {
      let part = node.tagName.toLowerCase();
      const cls = [...node.classList].slice(0, 2).join('.');
      if (cls) part += '.' + cls;
      const siblings = node.parentElement ? [...node.parentElement.children].filter(c => c.tagName === node.tagName) : [];
      if (siblings.length > 1) part += ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')';
      parts.unshift(part);
      if (node.id) break;
      node = node.parentElement;
    }
    return parts.join(' > ');
  }

  function reactInfo(el) {
    for (let node = el; node; node = node.parentElement) {
      const key = Object.keys(node).find(k => k.startsWith('__reactFiber$'));
      if (!key) continue;
      let f = node[key];
      let component = null, source = null;
      while (f) {
        const s = f._debugSource;
        if (s && !source) source = { file: s.fileName, line: s.lineNumber };
        if (typeof f.type === 'function' && f.type.name && !component) component = f.type.name;
        if (component && source) break;
        f = f._debugOwner || f.return;
      }
      return { component, source };
    }
    return {};
  }

  document.addEventListener('mousemove', (e) => {
    if (!armed) return;
    const el = e.target;
    if (el === btn || el === highlight) return;
    const r = el.getBoundingClientRect();
    highlight.style.display = 'block';
    highlight.style.left = r.left - 2 + 'px';
    highlight.style.top = r.top - 2 + 'px';
    highlight.style.width = r.width + 'px';
    highlight.style.height = r.height + 'px';
  }, true);

  let popup = null;
  function closePopup() {
    popup?.remove();
    popup = null;
  }

  // window.prompt is unavailable in Electron, so the instruction box is an
  // in-page popup anchored near the clicked element.
  function openPopup(el) {
    closePopup();
    const r = el.getBoundingClientRect();
    popup = document.createElement('div');
    popup.style.cssText = 'position:fixed;z-index:2147483647;width:320px;background:#18181b;border:1px solid #3f3f46;border-radius:12px;padding:10px;box-shadow:0 8px 24px rgba(0,0,0,.5);font:13px system-ui;color:#e4e4e7';
    popup.style.left = Math.min(Math.max(8, r.left), window.innerWidth - 336) + 'px';
    popup.style.top = Math.min(r.bottom + 8, window.innerHeight - 150) + 'px';

    const label = document.createElement('div');
    label.textContent = '\\u26f5 What should change about this element?';
    label.style.cssText = 'margin-bottom:6px;color:#93c5fd';
    const input = document.createElement('textarea');
    input.rows = 2;
    input.style.cssText = 'width:100%;box-sizing:border-box;background:#09090b;color:#e4e4e7;border:1px solid #3f3f46;border-radius:8px;padding:6px 8px;font:13px system-ui;resize:none';
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:6px;justify-content:flex-end;margin-top:8px';
    const cancel = document.createElement('button');
    cancel.textContent = 'Cancel';
    cancel.style.cssText = 'padding:5px 10px;border-radius:8px;border:none;background:#3f3f46;color:#e4e4e7;cursor:pointer;font:12px system-ui';
    const send = document.createElement('button');
    send.textContent = 'Create card';
    send.style.cssText = 'padding:5px 10px;border-radius:8px;border:none;background:#2563eb;color:#fff;cursor:pointer;font:12px system-ui';

    cancel.onclick = closePopup;
    const submit = () => {
      const instruction = input.value.trim();
      if (!instruction) return;
      const info = reactInfo(el);
      fetch('/__slipway/lens', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          instruction,
          selector: cssSelector(el),
          component: info.component || null,
          source: info.source || null,
          outerHTML: (el.outerHTML || '').slice(0, 600),
          page: location.pathname,
        }),
      }).then(() => {
        closePopup();
        btn.textContent = '\\u2713 card created';
        setTimeout(() => { btn.textContent = '\\u26f5 Lens'; }, 2000);
        armed = false;
        btn.style.background = '#18181b';
        highlight.style.display = 'none';
      });
    };
    send.onclick = submit;
    input.onkeydown = (ev) => {
      if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) submit();
      if (ev.key === 'Escape') closePopup();
      ev.stopPropagation();
    };

    row.append(cancel, send);
    popup.append(label, input, row);
    document.documentElement.appendChild(popup);
    input.focus();
  }

  document.addEventListener('click', (e) => {
    if (!armed || e.target === btn) return;
    if (popup && popup.contains(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    openPopup(e.target);
  }, true);
})();
`;
