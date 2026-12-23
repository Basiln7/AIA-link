import http from 'node:http';
import { handleIncoming } from '../src/aia-link.mjs';

export const memory = () => { const map = new Map(); return { map, get: async (id) => structuredClone(map.get(id) || null), put: async (x) => { map.set(x.id, structuredClone(x)); } }; };
export const memoryOutbox = () => { const o = memory(); return { ...o, due: async (t) => structuredClone([...o.map.values()].filter((j) => j.status === 'pending' && j.next_at <= t)) }; };

/** A receiver app on a free port. `app.fail = n` makes the next n events fail. */
export async function receiver({ accept = ['order.created'] } = {}) {
  const store = memory(), seen = new Set(), got = [];
  const app = { store, got, ids: [], fail: 0 };
  const server = http.createServer(async (req, res) => {
    let rawBody = ''; for await (const c of req.setEncoding('utf8')) rawBody += c;
    if (req.headers['webhook-id']?.startsWith('evt_')) app.ids.push(req.headers['webhook-id']);
    const out = await handleIncoming(store, {
      id: new URL(req.url, 'http://x').searchParams.get('id'), headers: req.headers, rawBody, accept, receiverName: 'CRM',
      isDuplicate: async (l, id) => seen.has(l.id + id), markProcessed: async (l, id) => { seen.add(l.id + id); },
      onEvent: async (l, event) => { if (app.fail > 0) { app.fail--; throw new Error('database is down (expected in this test)'); } got.push(event); return 'saved'; }
    });
    res.writeHead(out.status, { 'content-type': 'application/json' }); res.end(JSON.stringify(out.body));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  app.base = `http://127.0.0.1:${server.address().port}/aia-link`;
  app.close = () => { server.closeAllConnections?.(); return new Promise((r) => server.close(r)); };
  return app;
}
