/**
 * Injected into every page (once) as a single expression.
 * Kept in a real .js file so regex escapes are not mangled by template literals.
 */
(() => {
  const HELPERS_VER = '0.9.2';
  if (window.__mai?.contractVersion === 2 && globalThis.__rawHelpersVer === HELPERS_VER) return 'ready';

  const textOf = (el) => {
    const labelled = (el.getAttribute('aria-labelledby') || '')
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => el.ownerDocument.getElementById(id)?.textContent || '')
      .join(' ');
    const labels = el.labels ? [...el.labels].map((label) => label.innerText || label.textContent || '').join(' ') : '';
    return [
      el.innerText || el.textContent || '', el.value || '', el.getAttribute('aria-label') || '',
      labelled, labels, el.getAttribute('placeholder') || '', el.getAttribute('title') || '', el.getAttribute('alt') || '',
    ].join(' ').replace(/\s+/g, ' ').trim();
  };

  const composedParentOf = (node) => {
    if (node.assignedSlot) return node.assignedSlot;
    if (node.parentElement) return node.parentElement;
    return node.parentNode?.host || null;
  };

  // A reader lives for one synchronous operation only: styles/boxes must never
  // survive a user action or a page mutation. Shared ancestors are read once.
  const visibilityReader = () => {
    const ancestorHidden = new Map();
    const boxes = new Map();
    const frames = new Map();
    const box = (el) => {
      if (!boxes.has(el)) boxes.set(el, el.getBoundingClientRect());
      return boxes.get(el);
    };
    const styleOf = (el) => {
      const view = el.ownerDocument && el.ownerDocument.defaultView;
      return (view || window).getComputedStyle(el);
    };
    const hiddenByAncestor = (start) => {
      const path = [];
      let node = start;
      while (node && node.nodeType === 1 && !ancestorHidden.has(node)) {
        path.push(node);
        node = composedParentOf(node);
      }
      let hidden = !!(node && ancestorHidden.get(node) === true);
      for (let i = path.length - 1; i >= 0; i--) {
        const item = path[i];
        if (!hidden) {
          const s = styleOf(item);
          hidden = s.display === 'none' || Number(s.opacity) === 0;
        }
        ancestorHidden.set(item, hidden);
      }
      return !!(start && ancestorHidden.get(start) === true);
    };
    const styled = (el) => {
      const own = styleOf(el);
      if (own.visibility === 'hidden' || own.visibility === 'collapse') return false;
      if (own.display === 'none' || Number(own.opacity) === 0) return false;
      return !hiddenByAncestor(composedParentOf(el));
    };
    const visible = (el) => {
      const r = box(el);
      if (r.width < 1 || r.height < 1) return false;
      if (!styled(el)) return false;
      let win = el.ownerDocument && el.ownerDocument.defaultView;
      while (win && win !== window) {
        const frame = win.frameElement;
        if (!frame) return false;
        if (!frames.has(frame)) frames.set(frame, visible(frame));
        if (!frames.get(frame)) return false;
        win = frame.ownerDocument && frame.ownerDocument.defaultView;
      }
      return true;
    };
    return { visible, box };
  };
  const visible = (el) => visibilityReader().visible(el);

  const INTERACTIVE =
    'a,button,input,textarea,select,[role=button],[role=link],[role=checkbox],[role=tab],[role=textbox],[onclick],[contenteditable=true]';
  const TEXTY = 'a,button,[role=button],[role=link],input,textarea,li,span,div,h1,h2,h3,label,td,p';

  const ROLE_RE = /^role=([a-z]+)(?:\[name[*^$]?=["']?([^"']+)["']?\])?$/i;

  /** "text=Foo" / ":has-text(\"Foo\")" -> the needle, else null */
  const textNeedleOf = (s) => {
    let raw = null;
    if (s.startsWith('text=')) raw = s.slice(5);
    else if (s.startsWith(':has-text')) {
      const open = s.indexOf('(');
      if (open < 0) return null;
      raw = s.slice(open + 1, s.endsWith(')') ? -1 : undefined);
    }
    if (raw === null) return null;
    return raw.trim().replace(/^["']/, '').replace(/["']$/, '');
  };

  const roleSelector = (role) => {
    if (role === 'button') return 'button,[role=button],input[type=submit],input[type=button],input[type=reset]';
    if (role === 'link') return 'a,[role=link]';
    if (role === 'textbox') {
      return 'input:not([type=submit]):not([type=button]):not([type=reset]):not([type=checkbox]):not([type=radio]):not([type=file]):not([type=hidden]),textarea,[role=textbox],[contenteditable=true]';
    }
    if (role === 'checkbox') return 'input[type=checkbox],[role=checkbox]';
    if (role === 'combobox') return 'select,[role=combobox]';
    return '[role=' + role + ']';
  };

  /** top document plus every reachable same-origin frame document */
  const documents = () => {
    const out = [];
    const seen = new Set();
    const visit = (doc) => {
      if (!doc || seen.has(doc)) return;
      seen.add(doc);
      out.push(doc);
      let frames = [];
      try {
        frames = [...doc.querySelectorAll('iframe,frame')];
      } catch {
        return;
      }
      for (const frame of frames) {
        try {
          visit(frame.contentDocument);
        } catch {
          /* cross-origin iframe */
        }
      }
    };
    visit(document);
    return out;
  };

  /**
   * Every element matching the selector, including open shadow roots.
   * querySelectorAll alone stops at a shadow boundary, which is where most
   * modern component libraries keep their controls.
   */
  const queryAll = (selector) => {
    const out = [];
    const visit = (root) => {
      try {
        out.push(...root.querySelectorAll(selector));
      } catch {
        /* invalid selector in this root */
      }
      let hosts = [];
      try {
        hosts = root.querySelectorAll('*');
      } catch {
        return;
      }
      for (const host of hosts) {
        if (host.shadowRoot) visit(host.shadowRoot);
      }
    };
    for (const doc of documents()) visit(doc);
    return out;
  };

  // Keep reference identity across helper reinjection, but never recycle an
  // index for another node in this document. A second observer taking a
  // snapshot must not silently redirect an earlier observer's numbered target.
  const snapshotState = window.__rawSnapshotStateV1 || {
    refs: new Map(), nodeRefs: new WeakMap(), nextRef: 0, sequence: 0,
    documentId: typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID() : Date.now().toString(36) + '-' + Math.random().toString(36).slice(2),
    snapshotId: null,
  };
  if (!window.__rawSnapshotStateV1) Object.defineProperty(window, '__rawSnapshotStateV1', { value: snapshotState, configurable: true });
  const refs = snapshotState.refs;
  const actionNodes = new WeakMap();
  let nextActionNode = 0;
  const locatorError = (code, message, extra = {}) => Object.assign(new Error(code + ': ' + message), { code, ...extra });
  const normalizeText = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  const accessibleNameOf = (el) => {
    const aria = el.getAttribute('aria-label');
    if (aria) return normalizeText(aria);
    const ids = (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
    const labelled = ids.map((id) => el.ownerDocument.getElementById(id)?.textContent || '').join(' ');
    if (normalizeText(labelled)) return normalizeText(labelled);
    const labels = el.labels ? [...el.labels].map((label) => label.innerText || label.textContent || '').join(' ') : '';
    return normalizeText(labels || el.innerText || el.textContent || el.value || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt'));
  };

  // A node can still be connected to a document whose iframe was removed or
  // navigated. Validate the entire embedding chain before using its geometry.
  const refConnected = (el) => {
    if (!el.isConnected) return false;
    try {
      let doc = el.ownerDocument;
      while (doc && doc !== document) {
        const frame = doc.defaultView && doc.defaultView.frameElement;
        if (!frame || !frame.isConnected || frame.contentDocument !== doc) return false;
        doc = frame.ownerDocument;
      }
      return doc === document;
    } catch {
      // A frame may have navigated across origins since the last snapshot.
      return false;
    }
  };

  /** every locator syntax: number | css | css= | xpath= | text= | :has-text() | role= */
  const findAllPrimitive = (sel, exact = false) => {
    if (typeof sel === 'number' || (typeof sel === 'string' && /^#?\d+$/.test(sel.trim()))) {
      const index = Number(String(sel).trim().replace(/^#/, ''));
      const el = refs.get(index);
      if (el && !refConnected(el)) {
        refs.delete(index);
        snapshotState.nodeRefs.delete(el);
        return [];
      }
      return el ? [el] : [];
    }
    if (sel === undefined || sel === null || sel === '') return [];
    const s = String(sel).trim();

    if (s.startsWith('css=')) return queryAll(s.slice(4));

    if (s.startsWith('xpath=')) {
      const out = [];
      for (const doc of documents()) {
        const view = doc.defaultView || window;
        const it = doc.evaluate(s.slice(6), doc, null, view.XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
        for (let i = 0; i < it.snapshotLength; i++) out.push(it.snapshotItem(i));
      }
      return out;
    }

    const needle = textNeedleOf(s);
    if (needle !== null) {
      const lower = needle.toLowerCase();
      if (!lower) return [];
      const { visible } = visibilityReader();
      return queryAll(TEXTY)
        .filter(visible)
        .map((el) => ({ el, text: textOf(el) }))
        .filter((item) => exact ? normalizeText(item.el.innerText || item.el.textContent || item.el.value).toLowerCase() === lower : item.text.toLowerCase().includes(lower))
        .sort((a, b) => a.text.length - b.text.length)
        .map((item) => item.el);
    }

    const roleMatch = ROLE_RE.exec(s);
    if (roleMatch) {
      const { visible } = visibilityReader();
      const role = roleMatch[1].toLowerCase();
      const name = (roleMatch[2] || '').toLowerCase();
      return queryAll(roleSelector(role)).filter(
        (el) => visible(el) && (!name || (exact ? accessibleNameOf(el).toLowerCase() === name : textOf(el).toLowerCase().includes(name))),
      );
    }

    try {
      return queryAll(s);
    } catch {
      return [];
    }
  };

  const isLocatorObject = (sel) => sel !== null && typeof sel === 'object' && !Array.isArray(sel);
  const normalizeLocator = (sel) => {
    if (!isLocatorObject(sel)) return { selector: sel };
    const keys = new Set(['selector', 'ref', 'root', 'exact', 'nth', 'strict', 'snapshotId']);
    const selector = sel.selector ?? sel.ref;
    if (Object.keys(sel).some((key) => !keys.has(key)) || !['string', 'number'].includes(typeof selector) ||
        (sel.ref !== undefined && (!Number.isSafeInteger(sel.ref) || sel.ref < 0)) ||
        (sel.ref !== undefined && sel.selector !== undefined && Number(String(sel.selector).trim().replace(/^#/, '')) !== sel.ref) ||
        (sel.exact !== undefined && typeof sel.exact !== 'boolean') ||
        (sel.strict !== undefined && typeof sel.strict !== 'boolean') ||
        (sel.nth !== undefined && (!Number.isSafeInteger(sel.nth) || sel.nth < 0)) ||
        (sel.snapshotId !== undefined && typeof sel.snapshotId !== 'string')) {
      throw locatorError('LOCATOR_INVALID', 'expected selector or numeric ref, optional root/exact/nth/strict/snapshotId');
    }
    if (sel.snapshotId !== undefined && sel.snapshotId !== snapshotState.snapshotId) {
      throw locatorError('SNAPSHOT_STALE', 'take a fresh snapshot before acting', { snapshotId: snapshotState.snapshotId });
    }
    return { ...sel, selector };
  };
  const withinRoot = (el, root) => {
    const seen = new Set();
    for (let node = el; node && !seen.has(node);) {
      if (node === root) return true;
      seen.add(node);
      const parent = composedParentOf(node);
      if (parent) node = parent;
      else {
        try { node = node.ownerDocument?.defaultView?.frameElement; } catch { return false; }
      }
    }
    return false;
  };
  const findAll = (sel, depth = 0) => {
    if (depth > 8) throw locatorError('LOCATOR_INVALID', 'root nesting exceeds 8');
    const locator = normalizeLocator(sel);
    let matches = findAllPrimitive(locator.selector, locator.exact === true);
    if (locator.root !== undefined) {
      const roots = findAll(locator.root, depth + 1);
      if (roots.length !== 1) throw locatorError(roots.length ? 'LOCATOR_AMBIGUOUS' : 'LOCATOR_ROOT_NOT_FOUND', 'root must match exactly one element', { matches: roots.length });
      matches = matches.filter((el) => withinRoot(el, roots[0]));
    }
    return locator.nth === undefined ? matches : matches.slice(locator.nth, locator.nth + 1);
  };
  const resolve = (sel, opts = {}) => {
    const locator = normalizeLocator(sel);
    const matches = findAll(sel);
    const strict = locator.strict ?? opts.strict ?? false;
    if (strict && matches.length > 1) {
      throw locatorError('LOCATOR_AMBIGUOUS', 'matched ' + matches.length + ' elements; narrow the root or use an explicit nth', {
        matches: matches.length, candidates: matches.slice(0, 5).map((el) => ({ tag: String(el.tagName || '').toLowerCase(), text: textOf(el).slice(0, 100) })),
      });
    }
    return matches[0] || null;
  };
  const find = (sel, opts) => resolve(sel, opts);

  const isFixedContainingBlock = (style) => {
    if (style.transform && style.transform !== 'none') return true;
    if (style.perspective && style.perspective !== 'none') return true;
    if (style.filter && style.filter !== 'none') return true;
    if (style.backdropFilter && style.backdropFilter !== 'none') return true;
    if (style.rotate && style.rotate !== 'none') return true;
    if (style.scale && style.scale !== 'none') return true;
    if (style.translate && style.translate !== 'none') return true;
    if (style.contain && /\b(paint|layout|strict|content)\b/.test(style.contain)) return true;
    if (style.contentVisibility === 'auto') return true;
    if (style.willChange && /(?:^|,\s*)(transform|translate|rotate|scale|perspective|filter|backdrop-filter|contain|content-visibility)(?:,|$)/.test(style.willChange)) return true;
    return false;
  };

  const assertAxisAlignedStyle = (style) => {
    if (!style) return;
    const transform = style.transform;
    if (transform && transform !== 'none') {
      const m = /^matrix\(([^)]+)\)$/.exec(transform);
      const values = m ? m[1].split(',').map(Number) : [];
      if (values.length !== 6 || !values.every(Number.isFinite) || values[0] <= 0 || values[3] <= 0 || Math.abs(values[1]) > 1e-7 || Math.abs(values[2]) > 1e-7) {
        throw new Error('cannot safely target an iframe with a non-axis-aligned transform');
      }
    }
    if ((style.rotate && style.rotate !== 'none' && !/^0(?:deg|rad|turn)?$/.test(style.rotate)) || (style.perspective && style.perspective !== 'none')) {
      throw new Error('cannot safely target an iframe with a non-axis-aligned transform');
    }
    if (style.scale && style.scale !== 'none' && style.scale.split(/\s+/).some((n) => !(parseFloat(n) > 0))) {
      throw new Error('cannot safely target an iframe with a reflected transform');
    }
  };

  const clipByAncestors = (target, rect, view, checkTransforms) => {
    let { left, top, right, bottom } = rect;
    const targetStyle = view.getComputedStyle(target);
    if (checkTransforms) assertAxisAlignedStyle(targetStyle);
    let position = targetStyle.position;
    for (let node = composedParentOf(target); node?.nodeType === 1; node = composedParentOf(node)) {
      const style = view.getComputedStyle(node);
      if (style.display === 'contents') continue;
      if (checkTransforms) assertAxisAlignedStyle(style);
      const positioned = style.position && style.position !== 'static';
      if (position === 'fixed' && !isFixedContainingBlock(style)) continue;
      if (position === 'absolute' && !positioned && !isFixedContainingBlock(style)) continue;
      // A positioned ancestor can itself escape the overflow of intervening boxes.
      position = style.position;
      const clipX = /^(hidden|clip|scroll|auto)$/.test(style.overflowX || style.overflow || '');
      const clipY = /^(hidden|clip|scroll|auto)$/.test(style.overflowY || style.overflow || '');
      if (!clipX && !clipY) continue;
      const nr = node.getBoundingClientRect();
      const nx = node.offsetWidth ? nr.width / node.offsetWidth : 1;
      const ny = node.offsetHeight ? nr.height / node.offsetHeight : 1;
      if (clipX) {
        left = Math.max(left, nr.left + (node.clientLeft || 0) * nx);
        right = Math.min(right, nr.left + ((node.clientLeft || 0) + node.clientWidth) * nx);
      }
      if (clipY) {
        top = Math.max(top, nr.top + (node.clientTop || 0) * ny);
        bottom = Math.min(bottom, nr.top + ((node.clientTop || 0) + node.clientHeight) * ny);
      }
    }
    return { left, top, right, bottom };
  };

  const matchesHitTarget = (hit, target) => {
    for (let node = hit; node; node = composedParentOf(node)) {
      if (node === target) return true;
    }
    return false;
  };

  const deepElementFromPoint = (root, x, y) => {
    if (!root || typeof root.elementFromPoint !== 'function') return null;
    let hit = root.elementFromPoint(x, y);
    const seen = new Set();
    while (hit && hit.shadowRoot && !seen.has(hit)) {
      seen.add(hit);
      const inner = typeof hit.shadowRoot.elementFromPoint === 'function' ? hit.shadowRoot.elementFromPoint(x, y) : null;
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  };

  const absoluteRect = (el, scroll, forAction) => {
    const frames = [];
    let owner = el.ownerDocument && el.ownerDocument.defaultView;
    while (owner && owner !== window) {
      const frame = owner.frameElement;
      if (!frame) break;
      frames.push(frame);
      owner = frame.ownerDocument && frame.ownerDocument.defaultView;
    }
    if (scroll) {
      el.scrollIntoView({ block: 'center', inline: 'center' });
      for (const frame of frames) frame.scrollIntoView({ block: 'center', inline: 'center' });
    }
    const r = el.getBoundingClientRect();
    let left = r.left;
    let top = r.top;
    let right = r.right === undefined ? r.left + r.width : r.right;
    let bottom = r.bottom === undefined ? r.top + r.height : r.bottom;
    const layers = [];
    const elView = (el.ownerDocument && el.ownerDocument.defaultView) || window;
    if (forAction) {
      ({ left, top, right, bottom } = clipByAncestors(el, { left, top, right, bottom }, elView, false));
    }
    let win = el.ownerDocument && el.ownerDocument.defaultView;
    while (win && win !== window) {
      const frame = win.frameElement;
      if (!frame) break;
      const view = (frame.ownerDocument && frame.ownerDocument.defaultView) || window;
      const frameStyle = view.getComputedStyle(frame);
      const fr = frame.getBoundingClientRect();
      const sx = frame.offsetWidth ? fr.width / frame.offsetWidth : 1;
      const sy = frame.offsetHeight ? fr.height / frame.offsetHeight : 1;
      const padLeft = parseFloat(frameStyle && frameStyle.paddingLeft) || 0;
      const padTop = parseFloat(frameStyle && frameStyle.paddingTop) || 0;
      const ox = fr.left + ((frame.clientLeft || 0) + padLeft) * sx;
      const oy = fr.top + ((frame.clientTop || 0) + padTop) * sy;
      if (forAction) {
        if (Number.isFinite(win.innerWidth)) {
          left = Math.max(0, left); right = Math.min(win.innerWidth, right);
          top = Math.max(0, top); bottom = Math.min(win.innerHeight, bottom);
        }
        layers.push({ frame, ox, oy, sx, sy, parentDoc: frame.ownerDocument });
      }
      left = ox + left * sx; right = ox + right * sx;
      top = oy + top * sy; bottom = oy + bottom * sy;
      if (forAction) {
        ({ left, top, right, bottom } = clipByAncestors(frame, { left, top, right, bottom }, view, true));
      }
      win = frame.ownerDocument && frame.ownerDocument.defaultView;
    }
    if (forAction) {
      if (Number.isFinite(window.innerWidth)) {
        left = Math.max(0, left); right = Math.min(window.innerWidth, right);
        top = Math.max(0, top); bottom = Math.min(window.innerHeight, bottom);
      }
      if (right <= left || bottom <= top) throw new Error((frames.length ? 'iframe target' : 'target') + ' is fully clipped');
      let px = (left + right) / 2;
      let py = (top + bottom) / 2;
      for (let i = layers.length - 1; i >= 0; i--) {
        const layer = layers[i];
        if (layer.parentDoc && typeof layer.parentDoc.elementFromPoint === 'function') {
          const outerHit = deepElementFromPoint(layer.parentDoc, px, py);
          if (outerHit !== layer.frame) {
            throw new Error('iframe target is occluded or not hit-testable at computed coordinates');
          }
        }
        px = (px - layer.ox) / layer.sx;
        py = (py - layer.oy) / layer.sy;
      }
      const innerDoc = el.ownerDocument;
      if (innerDoc && typeof innerDoc.elementFromPoint === 'function') {
        const innerHit = deepElementFromPoint(innerDoc, px, py);
        if (!matchesHitTarget(innerHit, el)) {
          throw new Error((frames.length ? 'iframe target' : 'target') + ' is occluded or not hit-testable at computed coordinates');
        }
      }
    }
    return { x: (left + right) / 2, y: (top + bottom) / 2, w: right - left, h: bottom - top };
  };
  const rect = (el, forAction = true) => absoluteRect(el, true, forAction);

  // Observation only: callers may compare stableKey across two samples under
  // one deadline. Scrolling and input dispatch remain separate explicit actions.
  const actionability = (sel, opts = {}) => {
    const base = { ok: false, documentId: snapshotState.documentId, snapshotId: snapshotState.snapshotId };
    let el;
    try { el = resolve(sel, { strict: opts.strict ?? true }); }
    catch (error) {
      return { ...base, code: error.code || 'LOCATOR_INVALID', detail: error.message, matches: error.matches, candidates: error.candidates };
    }
    if (!el) return { ...base, code: 'ELEMENT_NOT_FOUND', matches: 0, visible: false };
    const shown = visible(el);
    let disabled = el.disabled === true;
    for (let node = el; node; node = composedParentOf(node)) {
      if (node.getAttribute?.('aria-disabled') === 'true' || (node.tagName === 'FIELDSET' && node.disabled)) disabled = true;
    }
    try { if (el.matches?.(':disabled')) disabled = true; } catch { /* optional DOM API */ }
    const readOnly = el.readOnly === true || el.getAttribute('aria-readonly') === 'true';
    const editable = el.isContentEditable === true || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) ||
      el.getAttribute('role') === 'textbox' || !!closestTo(el, '.monaco-editor,.cm-editor,.CodeMirror');
    const flags = { ...base, matches: findAll(sel).length, visible: shown, enabled: !disabled, disabled, readOnly, editable };
    if (!shown) return { ...flags, code: 'ELEMENT_NOT_VISIBLE' };
    if (disabled) return { ...flags, code: 'ELEMENT_DISABLED' };
    if (opts.editable && readOnly) return { ...flags, code: 'ELEMENT_READ_ONLY' };
    if (opts.editable && !editable) return { ...flags, code: 'ELEMENT_NOT_EDITABLE' };
    let box;
    try { box = absoluteRect(el, false, true); }
    catch (error) { return { ...flags, code: /clipped/.test(error.message) ? 'ELEMENT_OUTSIDE_VIEWPORT' : 'ELEMENT_OCCLUDED', detail: error.message }; }
    if (!actionNodes.has(el)) actionNodes.set(el, ++nextActionNode);
    return { ...flags, ok: true, code: 'READY', box, stableKey: JSON.stringify([snapshotState.documentId, actionNodes.get(el), box.x, box.y, box.w, box.h, disabled, readOnly]) };
  };

  /** interactive elements from a document and its same-origin frames/shadow roots */
  const collect = (root, out) => {
    try {
      out.push(...root.querySelectorAll(INTERACTIVE));
    } catch {
      /* cross-origin document */
    }
    let hosts = [];
    try {
      hosts = root.querySelectorAll('*');
    } catch {
      hosts = [];
    }
    for (const host of hosts) {
      if (host.shadowRoot) collect(host.shadowRoot, out);
    }
    let frames = [];
    try {
      frames = [...root.querySelectorAll('iframe,frame')];
    } catch {
      /* ignore */
    }
    for (const f of frames) {
      try {
        if (f.contentDocument) collect(f.contentDocument, out);
      } catch {
        /* cross-origin iframe: skip */
      }
    }
    return out;
  };

  const snapshotData = (opts) => {
    opts = opts || {};
    const scope = opts.scope || 'full';
    const max = Math.max(1, Math.min(Number(opts.max) || 400, 2000));
    const root = opts.root ? resolve(opts.root, { strict: true }) : null;
    if (opts.root && !root) throw locatorError('LOCATOR_ROOT_NOT_FOUND', 'snapshot root not found');
    const { visible, box } = visibilityReader();

    const inViewport = (el) => {
      if (scope !== 'viewport') return true;
      const r = box(el);
      return r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth;
    };

    const lines = [];
    // Remove indices left by an older build; numbering now lives in `refs`
    // so snapshotting never mutates the page's DOM or trips its observers.
    queryAll('[data-mai]').forEach((e) => e.removeAttribute('data-mai'));
    // Bound retained references without ever reassigning a removed number.
    for (const [index, node] of refs) {
      if (!refConnected(node)) { refs.delete(index); snapshotState.nodeRefs.delete(node); }
    }
    snapshotState.snapshotId = snapshotState.documentId + ':' + (++snapshotState.sequence);
    const elements = [];
    lines.push('# ' + (document.title || '').replace(/\s+/g, ' ').trim());
    lines.push('# ' + location.href);
    lines.push('# scope=' + scope + (opts.root ? ' root=' + opts.root : ''));
    lines.push('');
    lines.push('## elements');

    const candidates = root ? collect(root, []) : collect(document, []);
    let i = 0, truncated = false;
    for (const el of candidates) {
      if (!visible(el) || !inViewport(el)) continue;
      if (i >= max) { truncated = true; break; }
      const tag = el.tagName.toLowerCase();
      const type = el.getAttribute('type');
      let index = snapshotState.nodeRefs.get(el);
      if (index === undefined) {
        index = snapshotState.nextRef++;
        snapshotState.nodeRefs.set(el, index);
      }
      refs.set(index, el);
      const label = textOf(el).slice(0, 120);
      elements.push({ index, tag, type: type || '', label, ref: { ref: index, selector: index, snapshotId: snapshotState.snapshotId } });
      lines.push('[' + index + '] ' + tag + (type ? ':' + type : '') + ' "' + label + '"');
      i++;
    }
    if (truncated) lines.push('(element list truncated at ' + max + ')');
    if (!i) lines.push('(no interactive elements found)');

    lines.push('');
    lines.push('## text');
    const bodies = root ? [root] : documents().map((doc) => doc.body).filter(Boolean);
    lines.push(bodies.map((body) => body.innerText || '').join('\n\n').replace(/\n{3,}/g, '\n\n').slice(0, 6000));
    while (refs.size > 10_000) refs.delete(refs.keys().next().value);
    return { snapshotId: snapshotState.snapshotId, documentId: snapshotState.documentId, title: document.title || '', url: location.href, elements,
      truncated, snapshot: lines.join('\n') };
  };
  const snapshot = (opts) => snapshotData(opts).snapshot;

  const describe = (el) => ({
    tag: el.tagName.toLowerCase(),
    text: textOf(el).slice(0, 200),
    value: 'value' in el ? el.value : undefined,
    href: el.href || undefined,
    visible: visible(el),
    box: (() => {
      const r = absoluteRect(el, false, false);
      // x/y stay center points (what mouseMove/click expect); left/top are
      // the unambiguous corners.
      return {
        x: Math.round(r.x),
        y: Math.round(r.y),
        left: Math.round(r.x - r.w / 2),
        top: Math.round(r.y - r.h / 2),
        width: Math.round(r.w),
        height: Math.round(r.h),
      };
    })(),
  });

  const boundedInteger = (value, fallback, min, max) => Number.isFinite(Number(value)) ? Math.max(min, Math.min(Math.floor(Number(value)), max)) : fallback;
  const scrollInfo = (sel) => {
    const el = sel === undefined ? (document.scrollingElement || document.documentElement) : resolve(sel, { strict: true });
    if (!el) throw locatorError('ELEMENT_NOT_FOUND', 'scroll container not found');
    const top = Number(el.scrollTop) || 0, left = Number(el.scrollLeft) || 0;
    const width = Number(el.clientWidth) || 0, height = Number(el.clientHeight) || 0;
    const scrollWidth = Number(el.scrollWidth) || 0, scrollHeight = Number(el.scrollHeight) || 0;
    return { top, left, width, height, scrollWidth, scrollHeight,
      atTop: top <= 0, atBottom: top + height >= scrollHeight - 1, atLeft: left <= 0, atRight: left + width >= scrollWidth - 1 };
  };
  const scrollContainer = (sel, opts = {}) => {
    const el = sel === undefined ? (document.scrollingElement || document.documentElement) : resolve(sel, { strict: true });
    if (!el) throw locatorError('ELEMENT_NOT_FOUND', 'scroll container not found');
    const dx = Math.max(-100_000, Math.min(Number(opts.dx) || 0, 100_000));
    const dy = Math.max(-100_000, Math.min(opts.dy === undefined ? 800 : Number(opts.dy) || 0, 100_000));
    const before = scrollInfo(sel);
    if (typeof el.scrollBy === 'function') el.scrollBy({ left: dx, top: dy, behavior: 'instant' });
    else { el.scrollLeft = before.left + dx; el.scrollTop = before.top + dy; }
    return { before, after: scrollInfo(sel) };
  };
  const readTable = (sel, opts = {}) => {
    const el = resolve(sel, { strict: true });
    if (!el) throw locatorError('ELEMENT_NOT_FOUND', 'table not found');
    const maxRows = boundedInteger(opts.maxRows, 100, 1, 2000);
    const maxColumns = boundedInteger(opts.maxColumns, 50, 1, 200);
    const maxCellChars = boundedInteger(opts.maxCellChars, 1000, 1, 10_000);
    const maxChars = boundedInteger(opts.maxChars, 100_000, 1, 1_000_000);
    const rows = []; let headers = []; let observedRows = 0, usedChars = 0, truncated = false;
    for (const row of el.querySelectorAll('tr,[role=row]')) {
      if (opts.includeHidden !== true && !visible(row)) continue;
      const cells = [...row.querySelectorAll('th,td,[role=columnheader],[role=rowheader],[role=cell],[role=gridcell]')];
      if (!cells.length) continue;
      observedRows++;
      if (rows.length >= maxRows || usedChars >= maxChars) { truncated = true; continue; }
      const values = cells.slice(0, maxColumns).map((cell) => {
        const text = normalizeText(cell.innerText || cell.textContent);
        const remaining = Math.max(0, maxChars - usedChars);
        const value = text.slice(0, Math.min(maxCellChars, remaining));
        if (value.length < text.length) truncated = true;
        usedChars += value.length;
        return value;
      });
      if (cells.length > maxColumns) truncated = true;
      if (!headers.length && cells.every((cell) => cell.tagName === 'TH' || cell.getAttribute('role') === 'columnheader')) headers = values;
      else rows.push(values);
    }
    return { headers, rows, observedRows, truncated, renderedOnly: true };
  };

  /* ------------------------------------------------------------------ *
   * rich text injection
   * Plain `el.value = x` only reaches uncontrolled <input>/<textarea>.
   * Editors that own their own document model (Monaco, CodeMirror) and
   * every React-controlled field ignore it. Each probe below reports the
   * strategy that actually ran, so a silent no-op is never mistaken for
   * a successful write.
   * ------------------------------------------------------------------ */

  const viewOf = (el) => (el.ownerDocument && el.ownerDocument.defaultView) || window;

  const closestTo = (el, selector) => {
    if (!el || !el.closest) return null;
    try {
      return el.closest(selector);
    } catch {
      return null;
    }
  };

  const monacoFor = (el) => {
    const editor = viewOf(el).monaco && viewOf(el).monaco.editor;
    if (!editor || typeof editor.getEditors !== 'function') return null;
    let editors = [];
    try {
      editors = editor.getEditors() || [];
    } catch {
      return null;
    }
    if (!editors.length) return null;
    const domOf = (instance) => {
      try {
        return instance.getDomNode ? instance.getDomNode() : null;
      } catch {
        return null;
      }
    };
    const owner = editors.find((instance) => {
      const dom = domOf(instance);
      // a disposed editor can still be registered while its node is gone
      if (!dom || typeof dom !== 'object') return false;
      const domContains = typeof dom.contains === 'function' ? (node) => dom.contains(node) : () => false;
      const elContains = typeof el.contains === 'function' ? (node) => el.contains(node) : () => false;
      return dom === el || domContains(el) || elContains(dom);
    });
    if (owner) {
      return {
        kind: 'monaco',
        read: () => { try { return owner.getValue ? owner.getValue() : ''; } catch { return ''; } },
        write: (text) => owner.setValue(text),
      };
    }
    const focused = editors.find((instance) => {
      try {
        return typeof instance.hasTextFocus === 'function' && instance.hasTextFocus();
      } catch {
        return false;
      }
    });
    if (focused) {
      return {
        kind: 'monaco-focused',
        read: () => { try { return focused.getValue ? focused.getValue() : ''; } catch { return ''; } },
        write: (text) => focused.setValue(text),
      };
    }

    // Only fall back to a lone (or unidentifiable) editor when the target
    // really is part of one. Without this guard a page that happens to hold a
    // single Monaco instance swallows every setValue on the page, including
    // plain inputs that have nothing to do with the editor.
    const insideEditor = closestTo(el, '.monaco-editor') !== null;
    const hostsEditor = typeof el.querySelector === 'function' && el.querySelector('.monaco-editor') !== null;
    const isMonacoInput =
      (el.tagName || '').toLowerCase() === 'textarea' &&
      typeof el.classList?.contains === 'function' &&
      el.classList.contains('inputarea');
    if (!insideEditor && !hostsEditor && !isMonacoInput) return null;

    if (editors.length === 1) {
      return {
        kind: 'monaco-single',
        read: () => { try { return editors[0].getValue ? editors[0].getValue() : ''; } catch { return ''; } },
        write: (text) => editors[0].setValue(text),
      };
    }
    return { kind: 'monaco-ambiguous', count: editors.length, write: null, read: null };
  };

  const codeMirror5For = (el) => {
    const host = el.classList && el.classList.contains('CodeMirror') ? el : closestTo(el, '.CodeMirror');
    const instance = host && host.CodeMirror;
    return instance && typeof instance.setValue === 'function' ? instance : null;
  };

  const codeMirror6For = (el) => {
    const host = closestTo(el, '.cm-editor');
    const content = host ? host.querySelector('.cm-content') : null;
    const candidates = [el, content, host].filter(Boolean);
    for (const node of candidates) {
      const view = node.cmView && node.cmView.view;
      if (view && view.state && typeof view.dispatch === 'function') return view;
    }
    return null;
  };

  const selectAllContents = (el, doc) => {
    const selection = viewOf(el).getSelection ? viewOf(el).getSelection() : null;
    if (!selection) return false;
    const range = doc.createRange();
    range.selectNodeContents(el);
    selection.removeAllRanges();
    selection.addRange(range);
    return true;
  };

  const writeNativeValue = (el, text) => {
    const tag = (el.tagName || '').toLowerCase();
    const view = viewOf(el);
    const prototype = tag === 'textarea'
      ? (view.HTMLTextAreaElement || Object).prototype
      : tag === 'select'
        ? (view.HTMLSelectElement || Object).prototype
        : (view.HTMLInputElement || Object).prototype;
    const setter = Object.getOwnPropertyDescriptor(prototype, 'value') && Object.getOwnPropertyDescriptor(prototype, 'value').set;
    if (setter) setter.call(el, text);
    else el.value = text;
  };

  const setValue = (sel, value, opts) => {
    opts = opts || {};
    const text = String(value === undefined || value === null ? '' : value);
    const el = resolve(sel, { strict: true });
    if (!el) return { ok: false, strategy: 'none', detail: 'element not found: ' + String(sel) };

    const tag = (el.tagName || '').toLowerCase();
    const inputType = String(el.type || (el.getAttribute && el.getAttribute('type')) || '').toLowerCase();
    if (tag === 'input' && inputType === 'file') {
      return { ok: false, strategy: 'file-input', detail: 'file inputs must be written with setInputFiles()' };
    }

    const monaco = monacoFor(el);
    if (monaco && monaco.write) {
      let next = text;
      if (opts.append && typeof monaco.read === 'function') {
        try { next = String(monaco.read() || '') + text; } catch { next = text; }
      }
      monaco.write(next);
      return { ok: true, strategy: monaco.kind, length: next.length };
    }
    if (monaco && monaco.kind === 'monaco-ambiguous') {
      return {
        ok: false,
        strategy: monaco.kind,
        detail: 'window.monaco exposes ' + monaco.count + ' editors and none contains this element; pass the editor container',
      };
    }

    const cm5 = codeMirror5For(el);
    if (cm5) {
      let next = text;
      if (opts.append) {
        try { next = String(cm5.getValue ? cm5.getValue() : '') + text; } catch { next = text; }
      }
      cm5.setValue(next);
      return { ok: true, strategy: 'codemirror5', length: next.length };
    }

    const cm6 = codeMirror6For(el);
    if (cm6) {
      const current = cm6.state && cm6.state.doc && typeof cm6.state.doc.toString === 'function'
        ? cm6.state.doc.toString()
        : '';
      const next = opts.append ? current + text : text;
      cm6.dispatch({ changes: { from: 0, to: cm6.state.doc.length, insert: next } });
      return { ok: true, strategy: 'codemirror6', length: next.length };
    }

    el.scrollIntoView({ block: 'center' });
    el.focus();

    if (el.isContentEditable) {
      const doc = el.ownerDocument;
      const current = String(el.innerText || el.textContent || '');
      const next = opts.append ? current + text : text;
      let replaced = false;
      try {
        replaced = selectAllContents(el, doc) && doc.execCommand('insertText', false, next);
      } catch {
        replaced = false;
      }
      if (!replaced) {
        el.textContent = next;
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
      if (opts.notifyChange !== false) {
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return { ok: true, strategy: 'contenteditable', length: next.length };
    }

    const current = 'value' in el ? String(el.value === undefined || el.value === null ? '' : el.value) : '';
    const next = opts.append ? current + text : text;
    writeNativeValue(el, next);

    const view = viewOf(el);
    const InputEventCtor = view.InputEvent;
    const inputEvent = InputEventCtor
      ? new InputEventCtor('input', { bubbles: true, data: text, inputType: 'insertText' })
      : new Event('input', { bubbles: true });
    el.dispatchEvent(inputEvent);
    if (opts.notifyChange !== false) {
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return { ok: true, strategy: 'input', length: next.length };
  };

  Object.defineProperty(window, '__mai', {
    value: { contractVersion: 2, find, findAll, resolve, describe, visible, textOf, rect, actionability, snapshot, snapshotData, scrollInfo, scrollContainer, readTable, setValue },
    configurable: true,
  });
  globalThis.__rawHelpersVer = HELPERS_VER;
  return 'ready';
})()
