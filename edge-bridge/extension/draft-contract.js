// Classic script shared by the MV3 worker and the isolated contract tests.
// Do not accept executable expressions, arbitrary actions, or inferred identity.
(function installDraftContract(root) {
  const identity = Object.freeze(['tenant','subject','role','kind','record','item','revision']);
  const targets = ['field','button','request','receipt'];
  const uuid = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
  const object = o => o !== null && typeof o === 'object' && !Array.isArray(o);
  const exact = (o, required, optional = []) => object(o) && required.every(k => Object.hasOwn(o, k)) &&
    Object.keys(o).every(k => required.includes(k) || optional.includes(k));
  const text = s => typeof s === 'string' && s.length <= 160 && s.trim() === s && !/[\x00-\x1f\x7f]/.test(s);
  function requireValue(ok, code = 'DRAFT_INVALID_REQUEST') {
    if (!ok) throw new Error(code + ': managed draft v1 request refused');
  }
  function validate(input) {
    requireValue(object(input) && input.version === 1, 'DRAFT_UNSUPPORTED_VERSION');
    if (input.step !== 'bind' && input.step !== 'reconcile') {
      requireValue(exact(input, ['version','step','contextId']) && ['prepare','commit','verify','release'].includes(input.step));
      requireValue(typeof input.contextId === 'string' && uuid.test(input.contextId));
      return input;
    }
    requireValue(exact(input, ['version','step','spec'], input.step === 'reconcile' ? ['relatedOperationId'] : []));
    if (Object.hasOwn(input,'relatedOperationId')) requireValue(typeof input.relatedOperationId === 'string' && uuid.test(input.relatedOperationId));
    const s = input.spec;
    requireValue(exact(s, ['version','origin','expected','anchors','before','value','receiptPath','fieldText','buttonText',...targets], ['ttlMs','skipIfSatisfied','activation']));
    requireValue(s.version === 1, 'DRAFT_UNSUPPORTED_VERSION');
    requireValue(exact(s.expected, identity) && exact(s.anchors, identity));
    requireValue(identity.every(k => text(s.expected[k]) && s.expected[k].length > 0));
    requireValue(/^(0|[1-9][0-9]{0,14})$/.test(s.expected.revision));
    requireValue([s.buttonText,s.fieldText].every(value => text(value) && value.length > 0));
    requireValue(text(s.before) && text(s.value) && s.value !== '');
    requireValue(s.activation === undefined || ['pointer','element'].includes(s.activation));
    requireValue(s.skipIfSatisfied === undefined || typeof s.skipIfSatisfied === 'boolean');
    const fields = [...identity.map(k => s.anchors[k]), ...targets.map(k => s[k])];
    requireValue(fields.every(k => typeof k === 'string' && /^#[a-zA-Z_][-a-zA-Z0-9_]{0,95}$/.test(k)) &&
      new Set(fields).size === fields.length);
    requireValue(text(s.origin) && URL.canParse(s.origin));
    const url = new URL(s.origin);
    requireValue(url.origin === s.origin && (url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['127.0.0.1','[::1]','localhost'].includes(url.hostname))));
    requireValue(typeof s.receiptPath === 'string' && s.receiptPath.length <= 300 && /^\/(?:[a-zA-Z0-9_-]+\/)+$/.test(s.receiptPath));
    const ttlMs = s.ttlMs === undefined ? 30_000 : s.ttlMs;
    requireValue(Number.isInteger(ttlMs) && ttlMs > 0 && ttlMs <= 60_000);
    return { ...input, ttlMs };
  }

  function resourceKey({origin, expected}) {
    // A changed role, revision, tab or display name cannot split the same lock.
    return JSON.stringify([origin, expected.tenant, expected.kind, expected.record]);
  }
  root.RawDraftContract = Object.freeze({ validate, resourceKey, identity });
})(globalThis);
