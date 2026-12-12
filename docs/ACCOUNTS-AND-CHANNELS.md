# Accounts, channels and the web app

Three things a person needs from ClipForge: a way in, their own channels, and
the studio on the phone in their pocket. This is how each of them works.

---

## 1. Getting in

Every person meets the sign-in page before anything else. The studio has three
ways in:

| Way | Who uses it | What it needs |
|---|---|---|
| Email + password | people | nothing — the first account is enough |
| Google | people | `CLIPFORGE_GOOGLE_CLIENT_ID` / `_SECRET` / `_REDIRECT_URI` |
| Studio key | the owner, the desktop shell, the harnesses | `CLIPFORGE_API_KEY` |

**The modes.** `CLIPFORGE_AUTH_MODE` decides how hard the door is:

- `auto` (the default) — the studio starts open; the **first account created
  closes it**, and from then on every request needs a session. The mode is
  written into `settings['auth.mode']`, so it stays closed.
- `users` — accounts are required from the first request.
- `open` — nobody is ever asked. Right for one person on their own box.

**The key is the owner.** A request with `X-Clipforge-Key` (or
`Authorization: Bearer`) sees everything — every clip, every queue, every
person's rows. A session sees only its own rows.

**Passwords** are hashed with PBKDF2-HMAC-SHA256, 600 000 iterations, a random
salt per account, and a constant-time comparison:

```
pbkdf2-sha256$600000$<salt>$<hash>
```

**The session** is a cookie (`clipforge_session`, HttpOnly). It is what lets a
`<video>` tag load a clip — a tag cannot carry a header.

### SameSite and the cross-origin case

The dashboard and the API are often on different hosts (a phone loading the web
app, a hosted copy of the studio). A `Lax` cookie is not sent on those calls,
so:

- `CLIPFORGE_PUBLIC_URL` starting with `https://` → the cookie is
  `SameSite=None; Secure`, and the browser carries it.
- plain `http` → `SameSite=Lax` (browsers throw away `None` without `Secure`).

`CLIPFORGE_COOKIE_SAMESITE` overrides both.

---

## 2. Whose row is it

Ownership is kept in its own table rather than in a column on every table, so
the schema stays byte-identical to the old TypeScript API and the field-by-field
parity harness still passes:

```sql
CREATE TABLE row_owners (
  kind        TEXT NOT NULL,   -- clip | job | source | publish | device | task
  row_id      TEXT NOT NULL,
  owner_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (kind, row_id)
);
```

- A row with **no owner** is shared — everybody sees it (this is how the old
  single-user data stays visible).
- A row with an owner is visible only to that person.
- The filter runs **inside the SQL query**, not after it. Two things follow:
  a `LIMIT` counts only the rows the person may see, so their own older
  clips cannot fall off the end of the list; and the API does not make one
  lookup per row on the way.
- A **clip belongs to the person whose job produced it**. The render runs in
  the background, so it looks the owner up from the job and stamps the clip
  with it. Without that a clip has no owner, an unowned row is shared, and
  every person in the studio sees every clip.

---

## 3. Channels

Postiz holds the OAuth tokens, so Postiz is the one that knows what is
connected. ClipForge keeps its own mirror (`social_accounts`), hands people the
link to say yes, and pulls the truth back whenever Postiz answers.

**The catalogue** — 21 providers, using Postiz's own ids:

instagram, youtube, tiktok, facebook, twitter, linkedin, threads, pinterest,
reddit, twitch, vk, tumblr, flickr, mastodon, whatsapp, discord, telegram,
slack, email, gmail, microsoft.

**Two kinds of account**:

- **channel** — a page, a group, a profile. More than one per network.
- **mailbox** — an email address. More than one per network too: two Gmail
  accounts and an Outlook one sit happily under one person.

**Connect and reconnect.** ClipForge cannot connect anything on a person's
behalf — every network wants the owner to say yes at least once. So the studio
hands over the link (`/api/social/connect/:provider`, or
`/api/social/reconnect/:provider/:account` for one that has gone stale) and
checks afterwards whether it worked.

**Who owns a channel.** A Postiz integration belongs to the person who
**claimed** it — either by naming it (a handle, an address, or the integration
id) or by clicking *Connect* and saying yes on the network. An integration
nobody has claimed stays with nobody, and one person's page never lands in
another person's list. Without that rule every person in the studio would be
handed every other person's channels, because Postiz is one shared space.

**Sync.** `POST /api/social/sync` asks Postiz what is connected and confirms the
person's claims against it: a claim whose handle matches an integration is
marked connected (or *needs reconnect* when Postiz says the token has gone
stale), and an integration nobody claimed is left alone. A background task does
the same every `CLIPFORGE_SOCIAL_SYNC_INTERVAL_MS`. When Postiz cannot be
reached the studio keeps what it has and says so — it never guesses.

**Set once, set everywhere.** `POST /api/publish/queue` defaults the provider
and the integration id to the person's own connected channel, so a publish goes
to the right place without being told.

---

## 4. The web app

The dashboard is an installable PWA:

- `public/manifest.webmanifest` — name, icons (192, 512, maskable), shortcuts.
- `public/sw.js` — caches the shell; **never** `/api/` or `/media/`, because a
  stale clip list is worse than no clip list.
- `public/icon-*.png`, `public/apple-touch-icon.png`, `public/favicon.svg`.

The browser offers an **Install** button (the `beforeinstallprompt` event); it
appears in the rail once the browser is ready. On a phone the rail becomes a tab
bar at the bottom of the screen, with safe-area padding for the home bar.

---

## 5. The endpoints

```
GET    /api/auth/status        who may get in, and who is in now
GET    /api/auth/me            the person behind the cookie
GET    /api/auth/providers     email, and google when it is set up
POST   /api/auth/register      create an account
POST   /api/auth/signin        sign in
GET    /api/auth/google/start  Google's own sign-in screen
POST   /api/auth/logout        forget the session

GET    /api/social/providers   the catalogue, and what this person connected
GET    /api/social/accounts    this person's accounts
POST   /api/social/accounts    add one by hand (a second Gmail, an Outlook box)
DELETE /api/social/accounts/:id  forget one
POST   /api/social/sync        pull the truth back out of Postiz
GET    /api/social/connect/:provider      the link to say yes
GET    /api/social/reconnect/:provider/:id  the link to say yes again
GET    /api/social/defaults    where a publish goes when nobody says
```

---

## 6. Proving it

```bash
npm run api:auth      # 26 probes — accounts, sessions, ownership
npm run api:social    # 30 probes — claims, channels, mailboxes, connect, sync
npm run api:ownership # 10 probes — a real render, and who can see the clip
```

Both stand up a real API against a temp database (and a fake Postiz), and
check every claim above over HTTP.
