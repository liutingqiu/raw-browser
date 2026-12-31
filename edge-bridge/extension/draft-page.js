// Serialized by chrome.scripting.executeScript into the extension's ISOLATED
// world, top document only. This function must be entirely self-contained.
globalThis.RawDraftPage = function draftPage({ step, spec, watchId, ttlMs, point }) {
  const watches = globalThis.__rawDraftWatches ??= new Map();
  const fail = (reason, identity = 'unknown') => ({ ok:false, identity, reason });
  const current = watches.get(watchId);
  if (step === 'clear') {
    current?.clear();
    return { ok:true };
  }
  const recovering = step === 'reconcile';
  if (step === 'bind' || recovering) {
    if (!recovering && (current || watches.size >= 32)) return fail('WATCH_LIMIT');
  } else {
    if (!current || performance.now() >= current.until) return fail('WATCH_EXPIRED');
    if (current.intervened) return fail('HUMAN_INTERVENTION');
  }
  if (window !== window.top || location.origin !== spec.origin || document.readyState === 'loading') return fail('SCOPE_CHANGED');
  const nodes = {};
  const visible = el => {
    const box = el.getBoundingClientRect();
    if (!(box.width > 0 && box.height > 0) || box.bottom <= 0 || box.right <= 0 || box.top >= innerHeight || box.left >= innerWidth) return false;
    for (let n=el; n; n=n.parentElement) {
      const style = getComputedStyle(n);
      if (n.hidden || n.inert || style.visibility !== 'visible' || style.display === 'none' || Number(style.opacity) === 0) return false;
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
  const operationId = request.innerText.trim();
  if (!/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(operationId) ||
      !(receipt instanceof HTMLAnchorElement) || receipt.href !== spec.origin + spec.receiptPath + operationId ||
      (current && (current.operationId !== operationId || current.url !== location.href))) return fail('REQUEST_CHANGED','mismatch');
  // Recovery only checks the original business identity and receipt route.
  // The value and revision may have advanced. No handler, input or lease.
  if (recovering) return {ok:true, identity:'matched'};
  if (!(field instanceof HTMLInputElement) || field.type !== 'text' || field.readOnly || field.matches(':disabled') ||
      !(button instanceof HTMLButtonElement) || button.type !== 'button' || button.matches(':disabled') ||
      field.closest('[aria-disabled="true"]') || button.closest('[aria-disabled="true"]') ||
      (field.maxLength >= 0 && spec.value.length > field.maxLength)) return fail('CONTROL_UNAVAILABLE');
  if (field.value !== (current?.prepared ? spec.value : spec.before)) return fail('FIELD_CHANGED','mismatch');
  const hit = node => {
    const r = node.getBoundingClientRect();
    const x = Math.round(r.x + r.width/2), y = Math.round(r.y + r.height/2);
    const top = document.elementFromPoint(x, y);
    return top && (top === node || node.contains(top)) ? { x, y, width:r.width, height:r.height } : null;
  };
  const buttonBox = hit(button);
  if (!buttonBox || !hit(field)) return fail('TARGET_BLOCKED');
  if (point && Object.keys(buttonBox).some(k => point[k] !== buttonBox[k])) return fail('TARGET_MOVED');
  const active = document.activeElement;
  if (active && (active.isContentEditable || active.matches('input,textarea,select,iframe,[role="textbox"]')) ||
      !document.getSelection()?.isCollapsed) return fail('HUMAN_INTERVENTION');
  const sample = { ok:true, identity:'matched', operationId, point:buttonBox, preExisting:field.value === spec.value };
  if (step === 'bind') {
    const controller = new AbortController();
    const watch = { nodes, operationId, url:location.href, until:performance.now()+ttlMs, prepared:false, intervened:false };
    const clear = () => {
      controller.abort(); clearTimeout(watch.timer);
      if (watches.get(watchId) === watch) watches.delete(watchId);
    };
    watch.clear = clear;
    // A trusted event may also come from a debugger. Only the one identical
    // InputEvent constructed here can be attributed to our own draft edit.
    const observe = event => {
      if (event === watch.own) return;
      if (event.type === 'selectionchange' && event.target === field && document.activeElement !== field &&
          field.selectionStart === field.selectionEnd) return;
      watch.intervened = true;
    };
    const names = ['pointerdown','mousedown','touchstart','keydown','beforeinput','input','change','compositionstart',
      'compositionupdate','focusin','selectionchange','wheel','scroll','resize','pagehide','popstate','hashchange'];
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
      HTMLElement.prototype.click.call(button);
      return {...sample, activated:true, intervened:current.intervened};
    }
    return sample;
  }
  if (step !== 'prepare' || current.prepared) return fail('STEP_INVALID');
  // No await between validating all anchors and the one local field edit.
  // Deliberately avoid focus(), selection commands, scrolling or key events.
  current.prepared = true;
  if (field.value !== spec.value) {
    const event = new InputEvent('input', {bubbles:true, composed:true, inputType:'insertReplacementText'});
    current.own = event;
    try { field.value = spec.value; field.dispatchEvent(event); }
    finally { current.own = null; }
  }
  if (current.intervened || field.value !== spec.value) return { ...fail('HUMAN_INTERVENTION'), editAttempted:true };
  return { ...sample, prepared:true };
};
