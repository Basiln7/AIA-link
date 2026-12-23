// Two small apps on your computer, so you can try the whole flow by hand:
//
//   npm run demo      → open http://127.0.0.1:4100 (CRM) and http://127.0.0.1:4101 (Shop)
//
// Everything is kept in memory and the pages have no login: this is a demo, not a template for your
// admin panel. In a real app put these screens behind your own login and use your database.
import http from 'node:http';
import {
  createInvite, handleIncoming, approve, reject, disconnect,
  requestConnection, checkStatus, cancel, queueEvent, flushOutbox
} from '../src/aia-link.mjs';

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function createApp({ name, port, color, accept, sends, sample }) {
  const base = `http://127.0.0.1:${port}`;
  // Storage: four Maps. Replace them with four database tables.
  const incoming = new Map(), outgoing = new Map(), jobs = new Map(), seen = new Set();
  const store = (map) => ({ get: async (id) => map.get(id) || null, put: async (x) => { map.set(x.id, x); } });
  const inStore = store(incoming), outStore = store(outgoing);
  const outbox = {
    put: async (job) => { jobs.set(job.id, job); },
    due: async (t) => [...jobs.values()].filter((j) => j.status === 'pending' && j.next_at <= t)
  };
  const inbox = [];
  let flash = '', invite = null;

  const askForDecisions = async () => { for (const l of outgoing.values()) if (l.status === 'pending') await checkStatus(l); };
  let flushing = null;
  const flush = () => (flushing ||= flushOutbox(outbox, outStore).finally(() => { flushing = null; }));
  const timer = setInterval(() => askForDecisions().then(flush).catch(console.error), 5000);   // every minute is enough in a real app

  const button = (action, label, cls = '') => `<form method="post" action="${action}"><button class="${cls}">${label}</button></form>`;
  const page = () => {
    const [f, inv] = [flash, invite]; flash = ''; invite = null;
    return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(name)}</title>
<style>body{font:15px/1.5 system-ui,sans-serif;margin:0;background:#f6f7f9;color:#16181d}header{background:${color};color:#fff;padding:16px 24px}h1{font-size:20px;margin:0}main{max-width:620px;margin:0 auto;padding:16px 20px 40px}
h2{font-size:16px;margin:26px 0 8px}.box{background:#fff;border:1px solid #d9dde3;border-radius:10px;padding:12px 14px;margin:8px 0}.ask{border:2px solid #d99a00;background:#fffaeb}code{background:#eef0f3;padding:2px 6px;border-radius:4px;overflow-wrap:anywhere}
button{font:inherit;font-weight:600;border:0;border-radius:8px;padding:7px 14px;background:${color};color:#fff;cursor:pointer}button.no{background:#e5e8ec;color:#16181d}form{display:inline}input{font:inherit;padding:7px 9px;border:1px solid #8a93a0;border-radius:8px;width:100%;box-sizing:border-box;margin:0 0 8px}
.flash{background:#16181d;color:#fff;border-radius:8px;padding:8px 12px}small{color:#59616e}</style>
<header><h1>${esc(name)}</h1></header><main>${f ? `<p class="flash">${esc(f)}</p>` : ''}
<h2>Receive data from an app</h2>
${button('/invite', 'Get a URL and a code')} ${button('/refresh', 'Refresh', 'no')}
${inv ? `<div class="box">Paste both into the other app:<br>Webhook URL <code data-url>${esc(inv.url)}</code><br>Connection code <code data-code>${esc(inv.code)}</code><br><small>Shown once. Works once, for 24 hours.</small></div>` : ''}
${[...incoming.values()].filter((l) => l.status !== 'invited').map((l) => l.status === 'pending'
    ? `<div class="box ask"><b>${esc(l.sender.name)}</b> (${esc(l.sender.site)}) wants to send: <b>${l.events.map(esc).join(', ')}</b><p><small>Approve only if you gave it this code yourself.</small></p>${button('/approve?id=' + l.id, 'Approve')} ${button('/reject?id=' + l.id, 'Reject', 'no')}</div>`
    : `<div class="box"><b>${esc(l.sender.name)}</b> · ${esc(l.status)} ${l.status === 'active' ? button('/disconnect?id=' + l.id, 'Disconnect', 'no') : ''}</div>`).join('')}
<h2>Send data to an app</h2>
<form method="post" action="/connect"><input name="url" aria-label="Webhook URL" placeholder="Webhook URL" required><input name="code" aria-label="Connection code" placeholder="Connection code" required><button>Send connection request</button></form>
${[...outgoing.values()].map((l) => `<div class="box"><b>${esc(l.receiver_name)}</b> · ${esc(l.status)} ${['pending', 'active'].includes(l.status) ? button('/cancel?id=' + l.id, 'Remove', 'no') : ''}</div>`).join('')}
${outgoing.size ? `<form method="post" action="/send"><input name="text" aria-label="Text to send" value="${esc(sample)}"><button>Send ${esc(sends)}</button></form>` : ''}
${[...jobs.values()].reverse().map((j) => `<div class="box">${esc(j.type)}: ${esc(j.data.text)} · <b>${j.status === 'pending' ? 'waiting' : esc(j.status)}</b> <small>${esc(j.last_error)}</small></div>`).join('')}
<h2>Received (${inbox.length})</h2>
${inbox.map((e) => `<div class="box">${esc(e.type)}: <b>${esc(e.data.text)}</b> <small>from ${esc(e.from)}</small></div>`).join('') || '<small>Nothing yet.</small>'}</main></html>`;
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, base);
    const id = url.searchParams.get('id');
    const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    try {
      let rawBody = '';
      for await (const chunk of req.setEncoding('utf8')) { rawBody += chunk; if (rawBody.length > 256 * 1024) return req.destroy(); }

      // The webhook URL you hand out. This is the only part other apps talk to.
      if (url.pathname === '/aia-link' && req.method === 'POST') {
        const out = await handleIncoming(inStore, {
          id, headers: req.headers, rawBody, accept, receiverName: name,
          isDuplicate: async (link, eventId) => seen.has(link.id + eventId),
          markProcessed: async (link, eventId) => { seen.add(link.id + eventId); },
          onEvent: async (link, event) => { inbox.unshift({ ...event, from: link.sender.name }); }
        });
        return json(out.status, out.body);
      }

      // The admin page
      if (req.headers.host !== `127.0.0.1:${port}` || (req.headers.origin && req.headers.origin !== base)) return json(403, { error: 'Open ' + base });
      if (req.method === 'GET' && url.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(page()); }
      if (req.method !== 'POST') return json(404, { error: 'not found' });
      const form = new URLSearchParams(rawBody);
      switch (url.pathname) {
        case '/invite': invite = await createInvite(inStore, { name: 'Demo', baseUrl: base + '/aia-link' }); break;
        case '/approve': await approve(inStore, id); flash = 'Approved.'; break;
        case '/reject': await reject(inStore, id); flash = 'Rejected.'; break;
        case '/disconnect': await disconnect(inStore, id); flash = 'Disconnected.'; break;
        case '/connect': {
          const link = await requestConnection({ url: form.get('url'), code: form.get('code'), sender: { name, site: base }, events: [sends] });
          await outStore.put(link);
          flash = `Request sent. Now approve it in ${link.receiver_name}.`;
          break;
        }
        case '/cancel': if (outgoing.has(id)) await cancel(outgoing.get(id)); flash = 'Removed.'; break;
        case '/send':
          await askForDecisions();
          for (const link of outgoing.values()) await queueEvent(outbox, link, sends, { text: form.get('text') });
          await flush();
          break;
        case '/refresh': await askForDecisions(); await flush(); break;
        default: return json(404, { error: 'not found' });
      }
    } catch (e) {
      if (url.pathname === '/aia-link') return json(500, { error: 'temporary failure', code: 'temporary_failure' });
      flash = 'Error: ' + e.message;
    }
    res.writeHead(303, { location: '/' }); res.end();
  });
  server.on('close', () => clearInterval(timer));
  return new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve(server)); });
}

await createApp({ name: 'CRM', port: 4100, color: '#1d4ed8', accept: ['order.created'], sends: 'customer.updated', sample: 'Asha is now a VIP' });
await createApp({ name: 'Shop', port: 4101, color: '#047857', accept: ['customer.updated'], sends: 'order.created', sample: 'Order 1001: 2 coffee mugs' });
console.log(`Two apps are running. Open both side by side:

  CRM   http://127.0.0.1:4100   press "Get a URL and a code"
  Shop  http://127.0.0.1:4101   paste them, then approve the request in the CRM

Stop with Ctrl+C.`);
