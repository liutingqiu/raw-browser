/** Portable, tab-bound operations shared by the MCP facade and page runtime.
 * Browser/profile administration and tab lifecycle keep their explicit tools.
 */
export const PAGE_OPERATIONS = Object.freeze({
  url: 'read', title: 'read', text: 'read', html: 'read', snapshot: 'read',
  find: 'read', findAll: 'read', count: 'read', axSnapshot: 'read', frames: 'read', snapshotData: 'read', scrollInfo: 'read', describeScene: 'read',
  eval: 'write', click: 'write', dblclick: 'write', hover: 'write',
  mouseMove: 'write', mouseDown: 'write', mouseUp: 'write', dragAndDrop: 'write',
  setValue: 'write', fill: 'write', type: 'write', press: 'write', typeText: 'write',
  selectOption: 'write', setInputFiles: 'write', scroll: 'write',
  scrollContainer: 'write', readTable: 'read',
  goto: 'write', reload: 'write', back: 'write',
  waitForSelector: 'read', waitForMutation: 'read', waitForFunction: 'write',
  waitForURL: 'read', waitForResponse: 'read', waitForLoadState: 'read',
  waitForDownload: 'write', waitForNavigation: 'write',
  screenshot: 'read', fetch: 'write',
  pause: 'write', controlState: 'read', resume: 'write',
  perform: 'write', managedDraft: 'write', frameResolve: 'read', frameOperation: 'write',
});
export const PAGE_ALIASES = Object.freeze({ select: 'selectOption', waitFor: 'waitForSelector' });
export function resolvePageOperation(name) {
  const operation = Object.hasOwn(PAGE_ALIASES, name) ? PAGE_ALIASES[name] : name;
  return Object.hasOwn(PAGE_OPERATIONS, operation) ? operation : null;
}
