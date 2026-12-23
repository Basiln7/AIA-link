# Integration guide

How to add AIA Link to a real app. The message formats are in [SPEC.md](SPEC.md).

## 1. Storage

The library never touches your database. You give it small async functions.

| Name | Functions | Used by |
|---|---|---|
| `store` | `get(id)`, `put(link)` | Receiver: connections others asked for |
| `links` | `get(id)`, `put(link)` | Sender: connections you asked for |
| `outbox` | `put(job)`, `due(isoTime)` → jobs with `status = 'pending'` and `next_at <= isoTime`, oldest first | Sender: events to send |

The simplest tables keep the whole object as JSON, plus the columns you search by:

```sql
CREATE TABLE aia_incoming (id TEXT PRIMARY KEY, status TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE aia_outgoing (id TEXT PRIMARY KEY, status TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE aia_outbox   (id TEXT PRIMARY KEY, status TEXT NOT NULL, next_at TEXT NOT NULL, data TEXT NOT NULL);
CREATE INDEX aia_outbox_due ON aia_outbox (status, next_at);
CREATE TABLE aia_seen     (id TEXT PRIMARY KEY, at TEXT NOT NULL);   -- link id + event id; delete after 7 days
```

`put` inserts or replaces by `id`. Encrypt `link.secret` in `put` and decrypt it in `get`.
If several server processes share the database, make the step to `pending` conditional
(`UPDATE … WHERE id = ? AND status = 'invited'`), so two requests can't use one code.

## 2. Receiver

**The route.** Pass the raw body to `handleIncoming` and send back what it returns. Limit the body size (256 KB is plenty).

- `onEvent` should finish within 8 seconds. For slow work, save the event and process it later.
- If `onEvent` throws, the answer is `500` and the sender tries again.
- `isDuplicate` only looks up the id. `markProcessed` records it, after `onEvent` succeeded.
- An event can still arrive twice if the server stops between those two steps, so prefer "insert or update" over "insert".

**The screens.**

1. **Receive data from an app**: asks for a name, calls `createInvite`, and shows the URL and code once, with copy buttons.
2. **Waiting for your approval**: shows `sender.name`, `sender.site` and the events in plain words, with **Approve** and **Reject**.
   Add: *Approve only if you gave this code to this app yourself.* Show the sender's text as text, never as HTML.
3. **Receiving from**: every connection with its status, and **Disconnect**. Unused codes get **New code** (`newCode`).

## 3. Sender

**The form.** Ask for the webhook URL, the code and the events. `requestConnection` throws an error whose message
you can show, such as *Wrong connection code.*

**The loop.** Every minute, call `checkStatus` for each pending link and save it, then call `flushOutbox`.
Never run two flushes at once.

**When something happens,** call `queueEvent` for every connection. It ignores connections that are closed or
don't take that event. Save it in the same transaction as your own change if you can.

Retries wait 1 min, 5 min, 30 min, 2 h, 6 h, 12 h and 24 h. Then the job is marked `failed`: show it to your admin with a Retry button.

**Removing a connection:** call `cancel(link)` first, so the other app knows.

## 4. Naming events

- Use `noun.verb` in the past tense: `order.created`, `payment.received`.
- Put the whole record in `data`, not just an id, so the receiver doesn't have to call back.
- Don't change what an event means. Add a new event or a new field.

## 5. Test it

Run the checker against your app in both roles:

```bash
node bin/aia-link-check.mjs receiver "<webhook URL>" "<code>" --events order.created
node bin/aia-link-check.mjs sender
node bin/aia-link-check.mjs sender --reject
node bin/aia-link-check.mjs sender --retry
```

To test a sender that runs on a server, open a tunnel to your computer (for example
`cloudflared tunnel --url http://localhost:5310`) and add `--public-url https://….trycloudflare.com`.

## 6. Troubleshooting

| Message | Fix |
|---|---|
| Wrong connection code | Copy it again, or make a new code |
| This code was already used | A code works once: make a new connection |
| This code is more than 24 hours old | Make a new code |
| Nothing is waiting at this URL | The URL was cut off: it must include `?id=lnk_…` |
| Can't receive: … | The receiver's `accept` list doesn't have that event |
| Missing, wrong or old signature | Check the raw body (not re-made JSON), and that both server clocks are right |
| Not approved yet | The receiver's admin has to press Approve |
