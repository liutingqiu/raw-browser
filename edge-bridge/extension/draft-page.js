// Serialized by chrome.scripting.executeScript into the extension's ISOLATED
// world, top document only. This function must be entirely self-contained.
globalThis.RawDraftPage = function draftPage({ step, spec, watchId, ttlMs, point, wallStart, wallEnd,
    operationId:lookupId, preflight, recovery }) {
  const watches = globalThis.__rawDraftWatches ??= new Map();
  const lookup = step === 'lookup';
  const fail = (reason, identity = 'unknown') => lookup ? {
    state:reason === 'HUMAN_INTERVENTION' || reason === 'WATCH_EXPIRED' || reason === 'EXPIRED' ? 'unavailable' : 'scope_changed',
    intervened:reason === 'HUMAN_INTERVENTION',
  } : { ok:false, identity, reason };
  const current = watches.get(watchId);
  if (step === 'clear') {
    const intervened = current?.intervened === true, incomplete = !!current?.expected;
    current?.clear();
    return { ok:true, cleared:!watches.has(watchId), intervened, incomplete };
  }
  if (Date.now() < wallStart || Date.now() >= wallEnd) return fail('EXPIRED');
  const recovering = step === 'reconcile' || (lookup && !preflight);
  if (step === 'bind' || recovering) {
    if (!recovering && (current || watches.size >= 32)) return fail('WATCH_LIMIT');
  } else {
    if (!current || performance.now() >= current.until) return fail('WATCH_EXPIRED');
    // Background documents can defer scroll notifications. Re-read the
    // viewport and ancestor offsets synchronously before touching any node.
    if (current.intervened || current.scroll.some(([node,x,y])=>node.scrollLeft!==x || node.scrollTop!==y) ||
        current.visibility!==document.visibilityState) return fail('HUMAN_INTERVENTION');
    if (current.drifted) return fail('IDENTITY_CHANGED','mismatch');
  }
  if (window !== window.top || location.origin !== spec.origin || document.readyState === 'loading') return fail('SCOPE_CHANGED');
  const nodes = {};
  const visible = el => {
    const box = el.getBoundingClientRect();
    if (!(box.width > 0 && box.height > 0) || box.bottom <= 0 || box.right <= 0 || box.top >= innerHeight || box.left >= innerWidth) return false;
    for (let n=el; n; n=n.parentElement) {
      const style = getComputedStyle(n);
      if (n.hidden || n.inert || n.getAttribute('aria-hidden')?.toLowerCase() === 'true' || style.visibility !== 'visible' ||
          style.display === 'none' || Number(style.opacity) === 0) return false;
    }
    return true;
  };
  const targets = { ...spec.anchors, field:spec.field, button:spec.button, request:spec.request, receipt:spec.receipt };
  for (const [key, selector] of Object.entries(targets)) {
    const results = document.querySelectorAll(selector);
    if (results.length > 1) return fail('DUPLICATE_ANCHOR', 'ambiguous');
    const node = results[0];
    if (!node || !visible(node)) return fail('MISSING_ANCHOR');
    if (current && current.nodes[key] !== node) return fail('NODE_REPLACED','mismatch');
    if (Object.hasOwn(spec.expected,key) && !(recovering && key === 'revision') &&
        node.innerText?.trim() !== spec.expected[key]) return fail('IDENTITY_CHANGED','mismatch');
    nodes[key] = node;
  }
  const { field, button, request, receipt } = nodes;
  const operationId = request.innerText?.trim();
  if (!/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(operationId) ||
      !(receipt instanceof HTMLAnchorElement) || receipt.href !== spec.origin + spec.receiptPath + operationId ||
      (current && (current.operationId !== operationId || current.url !== location.href))) return fail('REQUEST_CHANGED','mismatch');
  // The v1 adapter expects plain business labels. Check their text fragments,
  // not an empty spot at the centre of a much wider containing block. A
  // nested or obscured source cannot be used as a visible identity claim.
  const readableText = (node, content = node) => {
    const style = getComputedStyle(node);
    if (!(parseFloat(style.fontSize) > 0) || [style.color,style.webkitTextFillColor].some(v=>v && /^rgba\(.*, 0\)$/.test(v))) return false;
    const range = document.createRange();
    range.selectNodeContents(content);
    const boxes = Array.from(range.getClientRects());
    return boxes.length > 0 && boxes.every(r => r.width > 0 && r.height > 0 &&
      r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight &&
      document.elementFromPoint(r.x + r.width/2, r.y + r.height/2) === node);
  };
  const readable = () => [...Object.keys(spec.anchors),'request','receipt'].every(key => {
    const node = nodes[key];
    return !node.children.length && node.textContent?.trim() && readableText(node);
  });
  // Check the current page even for read-only verification after the original
  // listener was released. No await or page code separates this check and GET.
  // Only explicit recovery can use an old operation on a fresh, matching page.
  if (lookup) {
    if (!readable() || (!recovery && lookupId !== operationId) || !/^[a-f0-9-]{36}$/i.test(lookupId)) return fail('SCOPE_CHANGED');
    return fetchReceipt();
  }
  // Recovery only checks the original business identity and receipt route.
  // The value and revision may have advanced. No handler, input or lease.
  if (recovering) return readable() ? {ok:true, identity:'matched'} : fail('ANCHOR_OBSCURED');
  if (!(field instanceof HTMLInputElement) || field.type !== 'text' || field.readOnly || field.matches(':disabled') ||
      !(button instanceof HTMLButtonElement) || button.type !== 'button' || button.matches(':disabled') ||
      field.closest('[aria-disabled="true"]') || button.closest('[aria-disabled="true"]') ||
      (field.maxLength >= 0 && spec.value.length > field.maxLength)) return fail('CONTROL_UNAVAILABLE');
  // An ID can be reassigned before we ever see a document. Bind the plain
  // button caption and the one native field label to the requested action.
  // Refuse indirect or conflicting accessible names in this narrow adapter.
  const label = field.labels?.length === 1 ? field.labels[0] : null;
  const named = (node, text) => !node.hasAttribute('aria-labelledby') &&
    (!node.hasAttribute('aria-label') || node.getAttribute('aria-label').trim() === text);
  if (!label || label.control !== field || !visible(label) ||
      Array.from(label.children).some(child => child !== field) || button.children.length) return fail('CONTROL_UNAVAILABLE');
  if ((current && current.label !== label) || label.innerText.trim() !== spec.fieldText ||
      button.innerText.trim() !== spec.buttonText || !named(button,spec.buttonText) ||
      !named(field,spec.fieldText) || !named(label,spec.fieldText)) return fail('CONTROL_CHANGED','mismatch');
  // Only a read-only skip may observe the target in place of the expected
  // prior value. It never issues a writable handle or relaxes prepare.
  const satisfied = step === 'bind' && spec.skipIfSatisfied === true && field.value === spec.value;
  if (!satisfied && field.value !== (current?.prepared ? spec.value : spec.before)) return fail('FIELD_CHANGED','mismatch');
  const hit = node => {
    const r = node.getBoundingClientRect();
    const x = Math.round(r.x + r.width/2), y = Math.round(r.y + r.height/2);
    const top = document.elementFromPoint(x, y);
    return top && (top === node || node.contains(top)) ? { x, y, width:r.width, height:r.height } : null;
  };
  const buttonBox = hit(button), fieldBox = hit(field);
  if (!buttonBox || !fieldBox) return fail('TARGET_BLOCKED');
  const labelText = Array.from(label.childNodes).filter(child => child.nodeType === Node.TEXT_NODE && child.data.trim());
  if (!readable() || !readableText(button) || !labelText.length ||
      !labelText.every(child => readableText(label,child))) return fail('ANCHOR_OBSCURED');
  const changed = (a,b) => Object.keys(a).some(k => a[k] !== b[k]);
  if ((point && changed(point,buttonBox)) || (current &&
      (changed(current.buttonBox,buttonBox) || changed(current.fieldBox,fieldBox)))) return fail('TARGET_MOVED');
  const active = document.activeElement;
  if (active && (active.isContentEditable || active.matches('input,textarea,select,iframe,[role="textbox"]')) ||
      !document.getSelection()?.isCollapsed) return fail('HUMAN_INTERVENTION');
  const sample = { ok:true, identity:'matched', operationId, point:buttonBox, preExisting:field.value === spec.value };
  if (step === 'bind') {
    const controller = new AbortController();
    const ancestors = new Set([document.scrollingElement].filter(Boolean));
    for (const el of [field,button]) for (let n=el.parentElement;n;n=n.parentElement) ancestors.add(n);
    const scroll = Array.from(ancestors,n=>[n,n.scrollLeft,n.scrollTop]);
    const watch = { nodes, label, operationId, url:location.href, until:performance.now()+ttlMs, prepared:false, intervened:false,
      scroll, buttonBox, fieldBox, visibility:document.visibilityState };
    // A role can change and change back between requests. Observe only the
    // declared anchors, without collecting intermediate text or identities.
    const drift = new MutationObserver(() => { watch.drifted = true; });
    for (const key of [...Object.keys(spec.anchors),'request']) {
      drift.observe(nodes[key],{subtree:true,childList:true,characterData:true,attributeFilter:['id','hidden','aria-hidden']});
    }
    drift.observe(receipt,{attributeFilter:['id','href']});
    const nameAttributes = ['aria-label','aria-labelledby','aria-hidden','hidden'];
    drift.observe(label,{subtree:true,childList:true,characterData:true,attributeFilter:['for',...nameAttributes]});
    drift.observe(button,{subtree:true,childList:true,characterData:true,attributeFilter:['disabled','id','type','aria-disabled',...nameAttributes]});
    drift.observe(field,{attributeFilter:['disabled','id','type','readonly','aria-disabled',...nameAttributes]});
    const clear = () => {
      controller.abort(); drift.disconnect(); clearTimeout(watch.timer);
      if (watches.get(watchId) === watch) watches.delete(watchId);
    };
    watch.clear = clear;
    // isTrusted is not an attribution mechanism. Allow only this edit, its
    // unfocused caret notification, and one exact, short-lived button sequence.
    const observe = event => {
      if (event === watch.own || watch.intervened) return;
      // Element blur can fire during Raw's own click when moving focus off a
      // non-input control. Only window blur marks loss of document focus.
      if (event.type === 'blur' && event.target !== window) return;
      if (event.type === 'selectionchange' && watch.awaitCaret && event.target === field &&
          document.activeElement !== field && field.selectionStart === field.selectionEnd && field.value === spec.value) {
        watch.awaitCaret = false;
        return;
      }
      const expected = watch.expected;
      if (expected && event.target === button && performance.now() <= expected.until &&
          event.type === expected.names[0] && (event.type === 'focusin' ||
          (event.button === 0 && !event.altKey && !event.shiftKey && !event.metaKey && !event.ctrlKey &&
          event.clientX === expected.x && event.clientY === expected.y &&
          (!event.pointerType || event.pointerType === 'mouse')))) {
        expected.names.shift();
        if (!expected.names.length) watch.expected = undefined;
        return;
      }
      watch.intervened = true;
    };
    const names = ['pointerdown','pointerup','pointercancel','mousedown','mouseup','click',
      'touchstart','touchmove','touchend','touchcancel','keydown','keyup','beforeinput','input',
      'change','compositionstart','compositionupdate','compositionend','focusin','blur','selectionchange',
      'wheel','scroll','dragstart','drop','paste','cut','contextmenu',
      'resize','visibilitychange','pagehide','freeze','resume','popstate','hashchange'];
    for (const name of names) window.addEventListener(name, observe, {capture:true, passive:true, signal:controller.signal});
    watches.set(watchId, watch);
    watch.timer = setTimeout(clear, ttlMs);
    return sample;
  }
  if (step === 'inspect' || step === 'activate') {
    if (!current.prepared || current.activated) return fail('STEP_INVALID');
    if (spec.activation !== 'element' && (document.visibilityState !== 'visible' || !document.hasFocus())) {
      return fail('FOREGROUND_REQUIRED','matched');
    }
    if (step === 'activate') {
      if (spec.activation !== 'element' || !point) return fail('STEP_INVALID');
      // Explicitly paired sites can accept an untrusted native element click.
      // No focus emulation, pointer movement, fallback or page-controlled code
      // between this final check and activation of the original button node.
      current.activated = true;
      current.expected = {names:['click'],x:0,y:0,until:performance.now()+100};
      HTMLElement.prototype.click.call(button);
      return {...sample, activated:true, intervened:current.intervened};
    }
    if (spec.activation !== 'element' && point) {
      const names = ['pointerdown','mousedown'];
      if (active !== button) names.push('focusin');
      names.push('pointerup','mouseup','click');
      current.expected = {names,x:point.x,y:point.y,until:Math.min(current.until,performance.now()+500)};
    }
    return sample;
  }
  if (step !== 'prepare' || current.prepared) return fail('STEP_INVALID');
  // No await between validating all anchors and the one local field edit.
  // Deliberately avoid focus(), selection commands, scrolling or key events.
  current.prepared = true;
  if (field.value !== spec.value) {
    const event = new InputEvent('input', {bubbles:true, composed:true, inputType:'insertReplacementText'});
    current.awaitCaret = true;
    current.own = event;
    try { field.value = spec.value; field.dispatchEvent(event); }
    finally { current.own = null; }
  }
  if (current.intervened || field.value !== spec.value) return { ...fail('HUMAN_INTERVENTION'), editAttempted:true };
  return { ...sample, prepared:true };

  async function fetchReceipt() {
    const unavailable = {state:'unavailable'};
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(1500,ttlMs));
    try {
      const response = await fetch(spec.origin + spec.receiptPath + lookupId, {
        method:'GET', cache:'no-store', mode:'same-origin', redirect:'error', credentials:'same-origin',
        referrerPolicy:'no-referrer', signal:controller.signal,
      });
      if (![200,404].includes(response.status) || response.redirected || Number(response.headers.get('Age')) > 0 ||
          !/^application\/json(?:\s*;|$)/i.test(response.headers.get('Content-Type') || '') ||
          Number(response.headers.get('Content-Length')) > 8192 || !response.body) return unavailable;
      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8',{fatal:true});
      let size = 0, text = '';
      for (;;) {
        const {done,value} = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 8192) { void reader.cancel().catch(()=>{}); return unavailable; }
        text += decoder.decode(value,{stream:true});
      }
      const value = JSON.parse(text + decoder.decode());
      if (!value || Array.isArray(value) || typeof value !== 'object') return unavailable;
      // A paired site can expose a fresh version even when no operation receipt
      // is available. This observation cannot by itself confirm causation.
      const read = selector => {
        const nodes = document.querySelectorAll(selector);
        return nodes.length === 1 ? nodes[0] : null;
      };
      const same = Object.keys(spec.expected).every(k => k === 'revision' || read(spec.anchors[k])?.innerText?.trim() === spec.expected[k]);
      const revision = read(spec.anchors.revision)?.innerText?.trim();
      const observed = same && read(spec.field)?.value === spec.value ?
        (revision === String(Number(spec.expected.revision)+1) ? 'changed' : 'present') : 'none';
      const intervened = globalThis.__rawDraftWatches?.get(watchId)?.intervened === true;
      if (response.status === 404) return value.status === 'missing' && Object.keys(value).length === 1 ? {state:'absent',observed,intervened} : unavailable;
      const receipt = {};
      for (const key of [...Object.keys(spec.expected),'operationId','value','previousRevision','status']) {
        if (typeof value[key] !== 'string' || value[key].length > 160) return unavailable;
        receipt[key] = value[key];
      }
      if (typeof value.applied !== 'boolean') return unavailable;
      receipt.applied = value.applied;
      return {state:'found',receipt,observed,intervened};
    } catch { return unavailable; }
    finally { clearTimeout(timer); controller.abort(); }
  }
};
