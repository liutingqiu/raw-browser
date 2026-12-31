import http from "node:http";
import crypto from "node:crypto";

function frame(text) {
  const body = Buffer.from(text);
  if (body.length < 126) return Buffer.concat([Buffer.from([129, body.length]), body]);
  const header = Buffer.alloc(4); header[0] = 129; header[1] = 126; header.writeUInt16BE(body.length, 2);
  return Buffer.concat([header, body]);
}
export async function identityBridge(profileId, token = 'fixture-token') {
  const sockets = new Set();
  const state = { profileId, epoch: 'epoch-' + profileId, token, calls: [], groupId: -1, onUrl: null, traceEcho: false, responseDelay: null };
  const version = () => ({ Browser: "RawChromeBridge/0.9.2", "Raw-Extension-Version": "0.9.2",
    "Raw-Profile-Id": state.profileId, "Raw-Bridge-Epoch": state.epoch, "Raw-Ready": true, ...state.version });
  const server = http.createServer((req, res) => {
    state.calls.push({ path: req.url, epoch: req.headers['x-raw-bridge-epoch'], traceId: req.headers['x-raw-trace-id'] });
    if (state.traceEcho && req.headers['x-raw-trace-id']) {
      res.setHeader('X-Raw-Trace-Id', req.headers['x-raw-trace-id']);
      res.setHeader('X-Raw-Host-Ms', '2');
      res.setHeader('X-Raw-Extension-Observed', req.url === '/json/version' ? '0' : '1');
      if (req.url !== '/json/version') res.setHeader('X-Raw-Extension-Ms', '1');
    }
    res.setHeader('Content-Type', 'application/json');
    if (req.headers['x-raw-bridge-token'] !== token) { res.writeHead(401); res.end('{}'); return; }
    const expected = req.headers['x-raw-bridge-epoch'];
    if (expected && expected !== state.epoch) { res.writeHead(409); res.end(JSON.stringify({code:'BRIDGE_RESTARTED'})); return; }
    if (req.url === '/json/version') { res.end(JSON.stringify(version())); return; }
    if (req.url === '/json/list') {
      const result = [{ id: '1', type: 'page', url: 'https://' + profileId + '.test/', title: profileId, windowId: 1, groupId: state.groupId }];
      res.end(JSON.stringify(result)); return;
    }
    res.writeHead(404); res.end('{}');
  });
  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.searchParams.get('bridgeEpoch') !== state.epoch) { socket.end('HTTP/1.1 409 Conflict\r\n\r\n'); return; }
    (state.channels ??= []).push(url.pathname);
    sockets.add(socket); socket.on('close', () => sockets.delete(socket));
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const opcode = buffer[0] & 15; const masked = buffer[1] & 128;
        let length = buffer[1] & 127; let offset = 2;
        if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); offset = 4; }
        if (length === 127) { if (buffer.length < 10) return; length = Number(buffer.readBigUInt64BE(2)); offset = 10; }
        const maskSize = masked ? 4 : 0;
        if (buffer.length < offset + maskSize + length) return;
        const mask = buffer.subarray(offset, offset + maskSize);
        const body = Buffer.from(buffer.subarray(offset + maskSize, offset + maskSize + length));
        buffer = buffer.subarray(offset + maskSize + length);
        if (masked) for (let i = 0; i < body.length; i++) body[i] ^= mask[i % 4];
        if (opcode === 8) { socket.end(Buffer.from([136, 0])); return; }
        if (opcode !== 1) continue;
        const message = JSON.parse(body.toString());
        state.calls.push({ method: message.method, params: message.params, traceId: message.traceId });
        if (message.method === 'Raw.cancelRequest') continue;
        let result = {};
        if (message.method === 'Runtime.evaluate') {
          const isUrl = message.params?.expression === 'location.href' || message.params?.expression?.includes('return (location.href)');
          if (isUrl) state.onUrl?.();
          result = { result: { value: isUrl ? 'https://' + profileId + '.test/' : true } };
        }
        if (message.method === 'Raw.managedDraft') result = state.draft?.(message.params) ?? {};
        if (message.method === 'Raw.findGroup') result = { groupId: null };
        if (message.method === 'Raw.groupTabs') { state.groupId = 5; result = { groupId: 5 }; }
        const rawTrace = state.traceEcho && message.traceId ? { traceId: typeof state.traceEcho === 'string' ? state.traceEcho : message.traceId, hostMs: 2, extensionObserved: true, extensionMs: 1 } : undefined;
        const reply = () => { if (!socket.destroyed) socket.write(frame(JSON.stringify({ id: message.id, result, ...(rawTrace ? { rawTrace } : {}) }))); };
        const delay = state.responseDelay?.(message) || 0;
        if (delay > 0) setTimeout(reply, delay); else reply();
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: server.address().port, state, close: async () => {
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  } };
}
