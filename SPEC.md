# SPEC: QR Code Doorbell (Cloudflare Worker)

## 1. Goal

A visitor scans the front-door QR code, receives an Italian/French/English page,
optionally enters a name, and taps **Ring**. Opening the page sends a silent
Telegram scan message, never an Echo announcement. An accepted ring schedules
three Telegram notifications and three Alexa announcements, then opens the
visitor's Jitsi video call. No visitor app, account, or phone number is required.

Each browser-cookie session allows **five accepted rings within a fixed ten-minute
window**. Automatic alerts do not consume additional rings. Residents receive
notifications in French, independently of the visitor's language.

## 2. Architecture and layout

One JavaScript ES-module Cloudflare Worker; no framework, build step, or runtime
dependencies. `DoorbellSession`, exported from the same file, is a SQLite-backed
Durable Object. Its required `SESSIONS` binding provides atomic counters; KV alone
would not reliably enforce a limit under concurrent requests. Optional `RATE` KV
is used only for best-effort scan throttling.

```
.
├── SPEC.md
├── README.md
├── package.json
├── package-lock.json
├── wrangler.toml
├── .gitignore
├── .dev.vars.example
├── src/worker.js
└── test/
    ├── worker.test.js
    └── bundle.test.js
```

`SPEC.md~` is an existing backup, not the authoritative specification.

External services: Telegram Bot API, Voice Monkey v3, and Jitsi Meet. Jitsi is
opened by URL; the Worker does not call a Jitsi API.

## 3. Configuration

Constants at the top of `src/worker.js`:

| Name | Meaning |
|---|---|
| `COOLDOWN_SECONDS` | 60 seconds between accepted rings **in the same session**; also scan KV TTL |
| `SESSION_SECONDS` | 600 seconds |
| `MAX_RINGS` | 5 accepted rings per session window |
| `ALERT_COUNT` | 3 alerts per channel per accepted ring |
| `ALERT_INTERVAL_MS` | 10,000 milliseconds |

Required Cloudflare Text environment variables (locally in `.dev.vars`):

| Name | Meaning |
|---|---|
| `JITSI_URL` | HTTPS moderated Jitsi **visitor** invitation URL |
| `VM_DEVICE` | Voice Monkey Speaker ID |
| `VM_API` | HTTPS announcement endpoint, normally `https://api-v3.voicemonkey.io/announce` |

These are read from `env` at request time, with no hardcoded fallback. Missing or
non-HTTPS `JITSI_URL` makes `GET /` return HTTP 503 `Doorbell configuration
unavailable`, with no scan notification. Missing/invalid Voice Monkey configuration
fails only Echo attempts, independently of Telegram. The visitor URL is safely
serialized into HTML; the Speaker ID and API configuration stay server-side.

Cloudflare secrets (also available locally via ignored `.dev.vars`):

| Name | Meaning |
|---|---|
| `VM_TOKEN` | Voice Monkey API token |
| `TG_TOKEN` | Telegram BotFather token |
| `TG_CHAT_ID` | Private chat/group ID, not bot ID; negative IDs allowed |
| `JITSI_HOST_URL` | HTTPS moderator/host URL for the resident's Telegram button |

Never expose `JITSI_HOST_URL` or API tokens in visitor HTML. The visitor URL is
necessarily public to anyone with the QR code; treat the moderator URL as secret.
`wrangler.toml` targets the existing `plain-rain-8c0b` Worker and declares
`SESSIONS` and the `v1` SQLite Durable Object migration. `RATE` remains optional.
Package scripts: `dev`, `deploy` (`wrangler deploy --keep-vars`, preserving
dashboard variables), and `test`.

## 4. Session semantics and rate limits

- `GET /` issues a random UUID `doorbell_session` cookie if absent/invalid.
- Cookie attributes: `HttpOnly; Secure; SameSite=Strict; Path=/` with a maximum
  lifetime of ten minutes. Session responses update its remaining lifetime, not
  a sliding ten-minute extension.
- The ten-minute window starts on the first successful session-state request.
  Its expiry is fixed; further rings, refreshes, and tabs sharing the cookie do
  not extend it. After expiry, a fresh window may start.
- Durable Object storage keeps only count, expiry, and next eligible ring time.
  A storage transaction atomically checks and increments the count. An alarm
  removes expired state. No names or IP addresses are stored.
- A ring rejected by the 60-second cooldown or five-ring limit schedules no
  alerts and consumes no quota. Notification failures do not refund quota.
- The fifth accepted ring is allowed; a sixth is rejected until the window ends.
- Quotas are per cookie session, not per human. Clearing cookies or using another
  browser starts a different session; this is not comprehensive abuse prevention.
- Missing or failing `SESSIONS` fails closed (503): never send unlimited rings.
- The previous optional, global KV `last` ring throttle is replaced by the
  required, per-session Durable Object cooldown. `RATE` is no longer used for rings.

## 5. Endpoints

### `GET /`

Returns self-contained HTML with `Content-Type: text/html; charset=utf-8` and
`Cache-Control: no-store`. Issues a session cookie if necessary. Unless the user
agent is a bot, schedules the silent scan notification through `ctx.waitUntil`.
All scan KV access and Telegram work happen in that background task; failures
do not delay or prevent page delivery.

If `env.JITSI_URL` is missing or not HTTPS, return the configuration 503 described
above without scheduling a scan. Successful pages use that configured visitor URL.

### `GET /session`

Requires `SESSIONS`; creates a new cookie session if its cookie has expired or is
missing, so a page left open can reset without reloading. Returns JSON:

```json
{"ok":true,"remaining":5,"expiresAt":1234567890000,"nextRingAt":0}
```

Timestamps are Unix milliseconds. Initializes/reset expired state and provides
server-authoritative feedback. No notifications are sent. Responses are no-store.

### `POST /ring`

Same session requirements. Optional JSON body `{ "nom": string }`. Missing,
invalid, null, or non-string names are treated as empty. Names retain Unicode
letters/numbers, spaces, hyphens, and straight/curly apostrophes, trimmed to at
most 30 Unicode code points.

On acceptance: increment once, schedule `ringAlerts` with `ctx.waitUntil`, and
immediately return the updated session JSON (do not await external services).
On rejection: return the same state with `"skipped":true` and `"reason":"limit"`
or `"reason":"cooldown"`. Both are HTTP 200.

Missing/invalid cookie: HTTP 400 `session_required`. Missing/failing binding:
HTTP 503 `session_unavailable`. An explicitly foreign `Origin` on POST is rejected
with HTTP 403 `invalid_origin`. No CORS headers are needed.

External notification failures do not affect an already accepted response.
All other method/path combinations return HTTP 404 `Not found`.

## 6. Visitor page and language

- Self-contained, mobile-first HTML/CSS/JS; no external assets/fonts/scripts.
- Browser script is embedded as literal text, not a bundled function's
  `toString()`, so normal/minified Wrangler bundles cannot introduce undefined
  Worker-only helpers into the page.
- Light/dark modes, large touch targets, accessible optional-name label and
  live status feedback.
- Supported languages: Italian (`it`), French (`fr`), English (`en`). Select the
  first supported browser preference, matching regional variants such as
  `fr-CA` or `en-US`. If none match, default to **Italian**.
- Initial HTML uses weighted `Accept-Language` (ignoring q=0). JavaScript uses
  `navigator.languages`/`navigator.language`, updating document `lang`, title,
  all visitor labels, privacy/policy notes, statuses, errors, and Jitsi fallback name.
- Explain: three alerts spaced ten seconds apart, five rings per ten minutes,
  optional name not stored, and essential session cookie.
- Fetch `/session` on load; show remaining rings and `m:ss` until reset. Update
  countdown each second and fetch fresh state at expiry and after history restore.
- Disable Ring while loading, submitting, on cooldown, or at the limit. State
  failures show a translated retry action instead of bypassing the quota.
- On click, disable immediately and POST `/ring`. Show updated feedback for
  1.5 seconds before redirecting; provide a manual video link as well.
- An accepted ring opens Jitsi. A cooldown skip also opens Jitsi, preserving the
  original call-access behavior. A limit skip stays on the page with reset feedback.
- A failed/network-timeout ring request still opens the call, but does not claim
  notifications were delivered. Browser session/ring fetches time out after 8 seconds.
- The visitor Jitsi URL uses `config.prejoinPageEnabled=false`,
  `config.disableDeepLinking=true`, and a URI-encoded JSON `userInfo.displayName`.
  Empty names use `Visitatore`, `Visiteur`, or `Visitor` according to UX language.

## 7. Notifications

### Scan (Telegram only)

Text: `👀 QR scanné à HH:MM, quelqu'un est sur la page`, using `fr-FR`, 24-hour
`Europe/Paris` time. `disable_notification: true`. Never announce on Echo.

Skip user agents matching, case-insensitively:
`bot|crawl|spider|preview|slurp|facebookexternalhit|whatsapp|telegram`.

With `RATE`, use key `scan` with 60-second TTL; this is best-effort throttling
because KV is eventually consistent and get/put is not atomic. Without `RATE`,
send on every non-bot opening. Scan failures are logged without sensitive details.

### Ring (three alerts per channel)

Schedule attempts at approximately **0, 10, and 20 seconds** after acceptance.
Each alert runs Telegram and Voice Monkey concurrently using
`Promise.allSettled`. One channel's failure never blocks the other or later
alerts. Each external request has a five-second timeout. Log only service names,
not raw fetch exceptions, tokens, visitor names, or moderator links.

These are background notification **attempts**, not guaranteed delivery or
exact wall-clock execution: network/Alexa latency and Worker lifecycle can delay
or interrupt delivery. The sequence normally finishes within the 30-second
post-response `waitUntil` window. No delivery retries beyond the three alerts,
answer detection, or cancellation are implemented.

Telegram: POST `https://api.telegram.org/bot<TG_TOKEN>/sendMessage`, plain text
(no `parse_mode`), audible notification (`disable_notification: false`):

```
🔔 Sonnette à HH:MM (alerte 1/3)
Visiteur : <name or "(nom non indiqué)">
```

Each alert has a `📹 Répondre (Jitsi)` inline button using the secret
`JITSI_HOST_URL` with `config.disableDeepLinking=true`, preserving other URL hash
parameters. HTTP errors and Telegram JSON `ok:false` are failures.

Echo: `"<name> sonne à la porte"` or `"Quelqu'un sonne à la porte"`. Voice Monkey
v3 uses POST JSON `device`, `speech`, `language:"fr-FR"`, and the existing
`soundbank://soundlibrary/alarms/beeps_and_bloops/boing_01` chime. Authenticate
with `Authorization: Bearer <VM_TOKEN>`. HTTP errors or `success` not true fail.

Verified documentation:
- https://voicemonkey.io/docs/api/announcement.html
- https://voicemonkey.io/docs/api/authentication.html

## 8. Security, privacy, and live checks

Secrets exist only in Cloudflare or ignored `.dev.vars`. No phone number is
collected. No explicit logging of names/IPs and no name persistence. Technical
session counters are temporary storage, unlike the old specification's blanket
“no data storage” statement. Telegram destination must be a private chat/group.

Validate on actual devices: Voice Monkey Speaker/chime and plan throttles;
Jitsi moderator authentication and visitor URLs; Safari/iPhone and Chrome/Android
WebRTC and hash settings. Jitsi may require an authenticated moderator. A browser
cannot guarantee a no-account experience imposed by the external Jitsi service.

## 9. Acceptance criteria

1. Non-bot GET serves localized/no-store HTML and schedules silent Telegram only;
   bot GET sends no notifications.
2. Italian, French, English, regional preferences, weighted headers, unsupported
   languages, and every status/placeholder/fallback name are handled as above.
3. An accepted ring schedules exactly three attempts per service at 0/10/20 seconds,
   returns immediately, and consumes exactly one of five rings.
4. Refreshing, back navigation, and concurrent requests cannot reset or exceed
   the quota for a given cookie session. A sixth ring schedules no notifications.
5. Feedback shows remaining rings, cooldown, and reset countdown; expired state
   allows a fresh ten-minute window, without a sliding extension on activity.
6. A cooldown skip consumes nothing; missing session storage sends nothing.
7. Invalid JSON/non-string names/HTML/emoji cannot crash notifications. Empty
   names use the French resident defaults and localized Jitsi visitor default.
8. Each channel failure is isolated; later alerts are still attempted. Ring API
   responses are independent of external failures. Limit rejection does not redirect.
9. Optional scan KV works independently of the required session Durable Object;
   absent KV does not break scan or ring functionality.
10. No API token or moderator URL appears in HTML; 375px light/dark rendering and
    actual mobile Jitsi calls are manually checked before production deployment.

Automated tests: `npm test`, including session loading and ring execution from
both normal and minified Wrangler bundles. Deployment/setup: `README.md`.

## 10. Out of scope

Manual Echo Show answer routine and Silk WebRTC support, self-hosted Jitsi,
phone-number detection, Home Assistant, per-human identity/anti-cookie-reset
enforcement, notification delivery guarantees, and stopping alerts when answered.
