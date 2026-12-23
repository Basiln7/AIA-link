<div align="center">

# AIA Link

**Connect any two apps with a URL, a one-time code and an "Approve" button.**

Signed webhooks, without anyone copying API keys or secrets.

[![test](https://github.com/Basiln7/AIA-link/actions/workflows/test.yml/badge.svg)](https://github.com/Basiln7/AIA-link/actions/workflows/test.yml)
![Node 18+](https://img.shields.io/badge/node-18%2B-339933)
![Zero dependencies](https://img.shields.io/badge/dependencies-0-blue)
[![MIT](https://img.shields.io/badge/license-MIT-black)](LICENSE)

<img src="assets/approve.png" alt="Two apps side by side. The CRM shows: Shop wants to send order.created, with Approve and Reject buttons. The Shop shows its order waiting for approval." width="900">

</div>

You have a shop, a CRM and a course platform, and they need to talk to each other. The usual way is to create
an API key, copy a secret, paste both somewhere else, and hope nobody shares them in a chat.

AIA Link works like pairing a TV with your phone:

1. The **receiving** app shows a webhook URL and a one-time code.
2. You paste both into the **sending** app and choose what it may send.
3. The receiving app asks: *"Shop wants to send order.created. Approve?"*

After you approve, signed events flow. Press **Disconnect** and they stop.

## Try it in one minute

There is nothing to install except Node 18+:

```bash
git clone https://github.com/Basiln7/AIA-link.git
cd AIA-link
npm run demo
```

Open http://127.0.0.1:4100 (CRM) and http://127.0.0.1:4101 (Shop) side by side, and connect them.

## How it works

```mermaid
sequenceDiagram
    actor R as Receiver's admin
    participant CRM as CRM (receiver)
    participant Shop as Shop (sender)
    R->>CRM: "Receive data from an app"
    CRM-->>R: webhook URL + one-time code
    R->>Shop: paste both, choose the events
    Shop->>CRM: connection.request (code, name, events, new secret)
    CRM-->>Shop: 202 pending
    CRM->>R: "Shop wants to send order.created"
    R->>CRM: Approve
    Shop->>CRM: connection.status (signed)
    CRM-->>Shop: active
    Shop->>CRM: order.created (signed)
    CRM-->>Shop: 200
```

The apps make and share the signing secret themselves, so no person ever sees it.

## Add it to your app

```bash
npm install github:Basiln7/AIA-link
```

Or copy [`src/aia-link.mjs`](src/aia-link.mjs) into your project: it is one file with no dependencies.

### Receive

```js
import express from 'express';
import { createInvite, handleIncoming, approve } from 'aia-link';

// "Receive data from an app" button: show url and code once
const { url, code } = await createInvite(store, { name: 'Shop', baseUrl: 'https://crm.example.com/aia-link' });

// The webhook URL. The signature covers the raw body, so don't parse it first
app.post('/aia-link', express.raw({ type: 'application/json' }), async (req, res) => {
  const out = await handleIncoming(store, {
    id: req.query.id,
    headers: req.headers,
    rawBody: req.body.toString('utf8'),
    receiverName: 'CRM',
    accept: ['order.created'],
    isDuplicate: (link, eventId) => db.seen.has(link.id, eventId),
    markProcessed: (link, eventId) => db.seen.add(link.id, eventId),
    onEvent: async (link, event) => { await db.orders.save(event.data); }
  });
  res.status(out.status).json(out.body);
});

// "Approve" button, behind your admin login
await approve(store, linkId);
```

### Send

```js
import { requestConnection, checkStatus, queueEvent, flushOutbox } from 'aia-link';

// "Send data to an app" form
const link = await requestConnection({
  url, code,
  sender: { name: 'Shop', site: 'https://shop.example.com' },
  events: ['order.created']
});
await links.put(link);                                   // status: 'pending'

// When something happens (it is kept safely until the connection is approved)
await queueEvent(outbox, link, 'order.created', { order_id: 1001, total: 1499 });

// Every minute
for (const l of await links.pending()) { await checkStatus(l); await links.put(l); }
await flushOutbox(outbox, links);                        // sends, and retries what failed
```

`store`, `links` and `outbox` are a few small functions over your own database.
The [integration guide](docs/GUIDE.md) has the tables, and [`examples/two-apps.mjs`](examples/two-apps.mjs) is a complete working example.

## What you get

- **A person approves every connection.** Before that, no data leaves the sender.
- **Codes are hard to abuse.** Each works once, for 24 hours, and locks after 10 wrong tries. Only a hash is stored.
- **Every event is signed** with [Standard Webhooks](https://www.standardwebhooks.com) (HMAC-SHA256), with replay protection.
- **Events survive outages.** The outbox retries for about two days, using the same event id so duplicates can be dropped.
- **Clean disconnects.** The receiver answers `410 Gone` and the sender stops by itself.
- **Works with any language.** It is plain HTTPS and JSON: read the [spec](docs/SPEC.md).

## Check any app

Built support in Python, PHP or Go? The checker plays the other side and tests every rule:

```bash
# your app receives: give it the URL and code your app made
node bin/aia-link-check.mjs receiver "<webhook URL>" "<code>" --events order.created

# your app sends: paste the URL and code it prints into your app
node bin/aia-link-check.mjs sender --retry
```

## When to use something else

| You want to | Use |
|---|---|
| Connect your own apps, or apps of people you know | **AIA Link** |
| Send to Zapier, Make or n8n | A plain webhook URL |
| Let strangers build on your public API | OAuth 2.0 |
| Move large files or thousands of events per second | A message queue or file storage |

## Security

The library checks codes, signatures, timestamps and approvals. Your app still has to:

- put the admin screens behind a login;
- encrypt `link.secret` in your database;
- use `https://` in production;
- on a server, refuse webhook URLs that point to private addresses, if people you don't trust can enter them (SSRF).

Found a problem? Please report it privately: see [CONTRIBUTING.md](CONTRIBUTING.md).

## Contributing

Ports to other languages, examples for other frameworks and bug reports are all welcome: see [CONTRIBUTING.md](CONTRIBUTING.md).

If AIA Link saves you some work, a ⭐ helps other people find it.

## License

[MIT](LICENSE)
