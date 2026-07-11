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

  document.addEventListener('click', (e) => {
    if (!armed || e.target === btn) return;
    e.preventDefault();
    e.stopPropagation();
    const el = e.target;
    const instruction = window.prompt('Slipway Lens \\u2014 what should change about this element?');
    if (!instruction || !instruction.trim()) return;
    const info = reactInfo(el);
    fetch('/__slipway/lens', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        instruction: instruction.trim(),
        selector: cssSelector(el),
        component: info.component || null,
        source: info.source || null,
        outerHTML: (el.outerHTML || '').slice(0, 600),
        page: location.pathname,
      }),
    }).then(() => {
      btn.textContent = '\\u2713 card created';
      setTimeout(() => { btn.textContent = '\\u26f5 Lens'; }, 2000);
      armed = false;
      btn.style.background = '#18181b';
      highlight.style.display = 'none';
    });
  }, true);
})();
`;
