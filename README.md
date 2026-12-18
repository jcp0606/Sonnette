# QR doorbell — installation guide

A visitor scans your QR code, optionally enters a name, and taps Ring. The page
supports Italian, French, and English, with Italian as the fallback. Opening it
sends a silent Telegram message. Each accepted ring schedules **three Telegram
notifications and three Alexa announcements at 0, 10, and 20 seconds**, then opens
a Jitsi video call. A cookie session allows five rings in ten minutes, with a
60-second cooldown between rings.

The resident's Telegram button uses a **private Jitsi moderator link**. The
visitor gets a different, public invitation link. Never interchange them.

## Component diagram

```mermaid
flowchart TD
    QR["Door QR code"] --> Visitor["Visitor's browser"]
    Visitor -->|"GET /: page and silent scan"| Worker
    Visitor -->|"POST /ring"| Worker
    subgraph Cloudflare["Cloudflare"]
        Worker["Doorbell Worker"]
        Sessions["SESSIONS Durable Object: 5 rings / 10 minutes"]
        Rate["Optional RATE KV: scan throttle"]
        Worker --> Sessions
        Worker --> Rate
    end
    Worker -->|"Silent scan; 3 ring alerts"| Bot["Telegram bot"]
    Bot --> Group["Private Telegram group: residents + existing bot"]
    Worker -->|"3 announcements: 0 / 10 / 20 seconds"| VM["Voice Monkey API"]
    VM --> Routine["Alexa routine"] --> Echo["Echo / Echo Show"]
    Visitor -->|"Visitor invitation URL"| Jitsi["Jitsi moderated meeting"]
    Group -->|"Private moderator button"| Jitsi
```

The easiest way to notify **several residents** is one private Telegram group
containing everyone and the existing bot. The Worker sends to a single group
`TG_CHAT_ID`; Telegram distributes each message to the members. No resident
registration, list of individual chat IDs, or extra bots are needed in this app.

## 1. Accounts and values you need

Use existing accounts/credentials if they are already configured. Creating a
second Worker or bot is not necessary.

| Value | Where to obtain it | Where it goes |
|---|---|---|
| `TG_TOKEN` | Telegram's official BotFather | Cloudflare secret |
| `TG_CHAT_ID` | A message update from your private chat/group | Cloudflare secret |
| `VM_TOKEN` | Voice Monkey console → API Tokens | Cloudflare secret |
| `VM_DEVICE` | Voice Monkey **Speaker** device ID | Cloudflare Text variable |
| `VM_API` | `https://api-v3.voicemonkey.io/announce` | Cloudflare Text variable |
| `JITSI_URL` | Jitsi visitor invitation URL | Cloudflare Text variable |
| `JITSI_HOST_URL` | Jitsi organizer/moderator URL for that same meeting | Cloudflare secret |
| `SESSIONS` | Created by Wrangler's Durable Object migration | Required Cloudflare binding |
| `RATE` | Optional Cloudflare KV namespace | Optional binding for scan throttling only |

You also need a Cloudflare account and an Amazon account with an Echo/Echo Show
connected to Alexa. **Do not put your Amazon password, Jitsi login password, or
Cloudflare login password in Worker code or secrets.** Those accounts are used
interactively to link/login to the services; this Worker does not need their
passwords. There is no separate Alexa API token in this implementation.

Keep tokens and the moderator URL in a password manager. Do not paste them into
source files, screenshots, support conversations, or public channels.

## 2. Install Node.js and prepare the project

Wrangler requires **Node.js 22.19.0 or newer**. With an existing nvm installation:

```sh
nvm install 22
nvm use 22
nvm alias default 22
```

Alternatively, install Node.js 22 using Homebrew on macOS:

```sh
brew install node@22
```

If using Homebrew, add its Node 22 binary directory to your shell PATH (once):

```sh
echo "export PATH=\"$(brew --prefix node@22)/bin:\$PATH\"" >> ~/.zshrc
source ~/.zshrc
```

Use one installation method, then verify and install the project dependencies:

```sh
node --version
npm --version
cd /Users/I036362/Home/Sonette
npm install
```

On another machine, replace that directory with your project location.

The commands below invoke Wrangler directly with `node`. This avoids the case
where `node --version` reports Node 22 but an old `npx` still launches Node 20.
If needed, inspect `type -a node npm npx` and run `hash -r`.

## 3. Telegram: get the bot token and destination chat ID

### 3.1 Create or reuse a bot (`TG_TOKEN`)

1. In Telegram, open the official [@BotFather](https://t.me/BotFather).
2. Send `/newbot`, choose a display name, and choose a unique username ending
   in `bot`.
3. BotFather returns an HTTP API token. Store the full token as **`TG_TOKEN`**.
   Its format includes a numeric prefix, a colon, and a long string; it is not
   the bot username.
4. For an existing bot, use BotFather's `/mybots` menu to manage its API token.
   Do not revoke an existing working token unless you intend to update every
   integration that uses it.

### 3.2 Start the conversation and obtain `TG_CHAT_ID`

For the simplest setup, use your **private conversation with the bot**:

1. Open your new bot's chat and tap **Start**, or send `/start`.
2. From your own trusted browser, inspect:

   ```text
   https://api.telegram.org/bot<TG_TOKEN>/getUpdates
   ```

   Replace `<TG_TOKEN>` locally with your token. This URL contains a secret:
   do not share it, and remove it from browser history when finished.
3. Find the update corresponding to your message. Copy **`message.chat.id`**:

   ```json
   {
     "message": {
       "chat": { "id": 123456789, "type": "private" },
       "text": "/start"
     }
   }
   ```

4. Store `123456789` (your actual value) as **`TG_CHAT_ID`**. Do not use the
   update ID, bot ID, username, or a value prefixed with `bot`.

### 3.3 Recommended for multiple residents: one private group

This is the simplest way to let several people receive alerts and answer the
doorbell. **Reuse the initial bot and its `TG_TOKEN`**:

1. In Telegram, create a **private group** such as `Home Doorbell`.
2. Add the residents who should receive alerts, then add your existing bot.
3. Send `/start@YourBotUsername` in the group, replacing the username with your
   bot's actual username. This provides an update the bot can receive even with
   its normal privacy mode enabled; disabling privacy mode is not necessary.
4. Inspect `getUpdates` as above and copy that group's **`message.chat.id`**.
   Group IDs are normally negative; preserve the minus sign and complete ID.
5. Replace the Worker secret **`TG_CHAT_ID`** with this group ID (section 6.4 or
   6.5). Keep `TG_TOKEN` unchanged. There is still only one destination, now the
   group instead of your personal conversation.
6. Ensure the bot has permission to send messages. Admin privileges are not
   normally required just to send messages; check the group's restrictions.
7. Ask each resident to enable notifications for this group and test a ring.

Every group member can see the alerts and use the same **Répondre (Jitsi)**
moderator button. Jitsi authentication or the organizer-page step may still
apply; membership does not create a separate Jitsi account automatically. Add
only trusted residents because messages contain visitor names and the private
moderator link. Do not use a public group/channel or a public invitation link.

To add/remove residents later, manage Telegram group membership; no Worker code
change is needed while the group ID stays the same. Someone who has already
copied the moderator link may retain access after removal: restrict or replace
the Jitsi meeting/link if that access must be revoked. If Telegram changes the
chat ID when converting a group to a supergroup, update `TG_CHAT_ID` accordingly.

If `result` is empty, send a fresh message and retry. Another application may
already be consuming updates. If Telegram reports an active webhook conflict,
check `getWebhookInfo`; do not remove another application's webhook without
understanding its impact. A dedicated doorbell bot avoids these conflicts.

Enable notifications for the destination chat. Scan messages are deliberately
silent; ring messages request sound, but Telegram/phone mute settings can still
suppress it. No Telegram webhook is needed for this Worker: it only sends messages.

## 4. Voice Monkey and Alexa: enable speech on your Echo

### 4.1 Enable the skill and link your Amazon account

1. Open the Alexa app → **More → Skills & Games** and find **Voice Monkey**.
   Enable it in the Amazon marketplace used by your Alexa account:
   [France](https://www.amazon.fr/dp/B08C6Z4C3R) /
   [Italy](https://www.amazon.it/dp/B08C6Z4C3R).
2. Complete account linking using the **same Amazon account** that owns your Echo.
   Accept the required notification permissions.
3. Sign in to the [Voice Monkey console](https://app.voicemonkey.io/) with that
   linked account. Keep the Echo online and check its volume/Do Not Disturb settings.

### 4.2 Create a Speaker and obtain its ID (`VM_DEVICE`)

1. Go to [Speakers](https://app.voicemonkey.io/speakers).
2. Choose **Add New Speaker**, give it a friendly name such as `Doorbell Echo`,
   and create it.
3. Copy its **device ID**, not just its friendly name or the physical Echo name.
   The device detail/API playground can show this ID; the authenticated
   [`GET /devices` API](https://voicemonkey.io/docs/api/devices.html) also lists IDs.
4. Store that ID as the Cloudflare **Text** environment variable `VM_DEVICE`
   (section 6.5), for example:

   ```text
   VM_DEVICE = YOUR_SPEAKER_DEVICE_ID
   ```

Use a **Speaker**, not a Routine Trigger. The Worker calls the announcement API
to speak; a trigger-only device does not serve that purpose.

### 4.3 Connect the Speaker to the physical Echo using an Alexa routine

Voice Monkey v3 exposes a smart-home device named **Alexa Voice Monkey v3**.
Speakers appear as events under **VM Speakers**; they are not separate physical
Echo devices. Alexa app wording may vary by locale/version.

1. Alexa app → **More → Routines → +**.
2. **When this happens → Smart Home → Alexa Voice Monkey v3 → VM Speakers**.
3. Select the event with your Speaker's friendly name.
4. **Add action → Skills → Voice Monkey**. Prefer this Skills action over a
   typed Custom command. If unavailable, follow Voice Monkey's documented
   localized fallback for opening the skill.
5. Under **From**, select the physical Echo/Echo Show that should announce the ring.
6. Save and enable the routine.
7. In the Voice Monkey console, click the Speaker's **Test** button. Confirm that
   the chosen Echo speaks before proceeding with Cloudflare.

If the v3 device/event is missing, allow a short sync delay and refresh Alexa's
device list. Verify account linking. For multiple Echos, Voice Monkey documents
one routine per Echo with the same Speaker event and a different **From** device.

### 4.4 Create the API token (`VM_TOKEN`)

1. Open [API Tokens](https://app.voicemonkey.io/tokens).
2. Choose **Create New Token**, name it `QR Doorbell`, and create it.
3. Copy the token and store it as **`VM_TOKEN`**.
4. Optionally test an announcement in the console's API playground using your
   Speaker ID. This makes an actual announcement on your Echo.

The Worker uses Voice Monkey **v3**:
`POST https://api-v3.voicemonkey.io/announce`, bearer-token authentication, and
JSON `device`, `speech`, `language: "fr-FR"`, and a chime. Resident announcements
remain French regardless of the visitor's UX language. Check plan quotas/rate
limits: every accepted ring makes three announcement attempts.

The routine above enables announcements only. A voice command such as “Alexa,
answer the doorbell” opening a video call on an Echo Show is a separate, optional
manual setup. This Worker does not implement it; Silk/WebRTC support varies.

## 5. Jitsi: obtain matching visitor and moderator links

### 5.1 Create a moderated meeting

1. Open [Jitsi Moderated Meetings](https://moderated.jitsi.net/) in a trusted
   browser and use its meeting creation/booking flow. Complete authentication
   if requested by the service.
2. Keep the generated organizer/management link private. On the meeting's
   management page, identify the visitor invitation link and **Join as moderator**.
3. Copy the invitation/participant URL. It commonly points to
   `https://meet.jit.si/moderated/<long-id>`. It does **not** confer moderator rights.
4. Store that exact visitor URL as the Cloudflare **Text** environment variable
   `JITSI_URL`:

   ```text
   JITSI_URL = https://meet.jit.si/moderated/YOUR_VISITOR_MEETING_ID
   ```

5. Store the private organizer/moderator URL for **the same meeting** as
   **`JITSI_HOST_URL`**. It must be an HTTPS URL.

There is no Jitsi API key or account password consumed by this Worker. The private
moderator URL, and any credentials it contains, are the sensitive value.

### 5.2 Joining directly as moderator from Telegram

Two URLs can play different roles:

- **Organizer/management URL:** may open a page with copy-link controls and
  **Join as moderator**. This is normal and may be the more reusable option.
- **Direct moderator room URL:** the target of **Join as moderator**; it may
  include a signed token and can potentially skip that management page.

To obtain a direct target for your own meeting:

1. Click **Join as moderator** and, once in the meeting, inspect/copy the browser
   address. Do not use Jitsi's generic **Invite** link: that is for visitors.
2. If the address no longer contains the moderator credential, inspect the
   authorized management page in your browser's Developer Tools → **Network**.
   Its room-details request (`/rest/rooms/...`) can return **`joinUrl`** and
   **`moderatorUrl`**. `joinUrl` is the visitor link; `moderatorUrl` is the direct
   moderator target. Treat that response as secret; do not share screenshots.
3. Test reopening the direct moderator URL, including later and from the browser
   used by Telegram. Only use it for `JITSI_HOST_URL` if it actually restores
   moderator access. Do not edit or strip its token/query parameters.
4. If it expires, requires login, or loses moderator access, use the reusable
   organizer URL and accept the extra **Join as moderator** step. A static Worker
   secret does not refresh expiring Jitsi credentials automatically.

`config.prejoinPageEnabled=false` skips a room's pre-join UI; it does not bypass
the organizer page or grant moderator rights. `config.disableDeepLinking=true`
requests in-browser joining but cannot control Telegram's choice of webview.
If authentication fails in Telegram's embedded browser, open the link in Safari
or Chrome, where you can log in normally.

Validate the pair with two devices: the visitor joins with `JITSI_URL`, and you
join that same room as moderator with `JITSI_HOST_URL`. Check camera/microphone
permissions. Jitsi's current authentication requirements and mobile behavior are
external to this project; verify them before putting the QR code on the door.

## 6. Cloudflare: deploy to the correct Worker and add secrets

### 6.1 Log in and check the target

```sh
node ./node_modules/wrangler/bin/wrangler.js login
node ./node_modules/wrangler/bin/wrangler.js whoami
```

Make sure this is the Cloudflare account that owns the desired Worker. The current
project deliberately targets **`plain-rain-8c0b`**, not a new Worker named
`sonnette`. Check the first line of `wrangler.toml`:

```toml
name = "plain-rain-8c0b"
```

For another installation, change this to your own Worker name. The account's
workers.dev subdomain also differs; use the URL printed by deployment, not this
installation's URL blindly.

### 6.2 Required session binding

Keep these entries in `wrangler.toml`:

```toml
[[durable_objects.bindings]]
name = "SESSIONS"
class_name = "DoorbellSession"

[[migrations]]
tag = "v1"
new_sqlite_classes = ["DoorbellSession"]
```

Wrangler creates the SQLite Durable Object namespace and attaches it on deploy.
**Do not create a text secret or KV namespace called `SESSIONS`.** It must be a
Durable Object binding. The Worker exports the matching `DoorbellSession` class.

If the Worker already has Durable Object migrations, preserve its migration
history and append a suitable unique migration instead of replacing it. After
the initial migration, keep the history unchanged during ordinary code updates.

### 6.3 Test and deploy

```sh
npm test
node ./node_modules/wrangler/bin/wrangler.js deploy --keep-vars
```

`--keep-vars` preserves ordinary variables managed in the dashboard. Existing
secrets remain on the targeted Worker. Normal bundling is supported; there is no
need for `--no-bundle`. The `npm run deploy` script also includes `--keep-vars`.

For a new installation, this first deploy provisions the Worker/binding. Do not
publish the QR code until the following secrets, Text variables, and end-to-end
checks are complete.

### 6.4 Add the four production secrets using Wrangler

Run these commands individually. Each prompts for its value; paste only the
value, without the variable name, quotes, or angle brackets:

```sh
node ./node_modules/wrangler/bin/wrangler.js secret put TG_TOKEN
node ./node_modules/wrangler/bin/wrangler.js secret put TG_CHAT_ID
node ./node_modules/wrangler/bin/wrangler.js secret put VM_TOKEN
node ./node_modules/wrangler/bin/wrangler.js secret put JITSI_HOST_URL
```

Use the Telegram bot token, full destination ID, Voice Monkey token, and private
Jitsi HTTPS moderator URL gathered above. These commands use the Worker name in
`wrangler.toml`; check it before running them. Skip replacing secrets that are
already correct. For command targets outside this project, explicitly specify
`--name YOUR_WORKER_NAME`.

List **names only** to confirm presence, without revealing their values:

```sh
node ./node_modules/wrangler/bin/wrangler.js secret list
```

### 6.5 Add Text variables and/or secrets in the Cloudflare dashboard

1. Open **Workers & Pages → plain-rain-8c0b → Settings → Variables and Secrets**
   (labels can vary slightly).
2. Add these three required **Text** variables (do not paste surrounding quotes):

   | Name | Value |
   |---|---|
   | `VM_DEVICE` | Your Voice Monkey Speaker ID, e.g. `alexa-h9mgf` |
   | `VM_API` | `https://api-v3.voicemonkey.io/announce` |
   | `JITSI_URL` | Your public Jitsi **visitor** invitation URL |

3. If not already added via Wrangler, add the four names from section 6.4 as
   **Secret/encrypted** values. Keep `JITSI_HOST_URL` private; never use it as
   the visitor `JITSI_URL`. Save/apply or deploy the settings as requested.
4. Check that you selected the **same Worker and environment** used by your URL.
   Secrets on `sonnette` do not configure `plain-rain-8c0b`, and vice versa.
5. Under that Worker's **Bindings**, verify **`SESSIONS → DoorbellSession`**.

The Worker reads `VM_DEVICE`, `VM_API`, and `JITSI_URL` from `env` at request time;
no source edit is needed to change them. They have **no hardcoded fallback**.
Missing/invalid HTTPS `JITSI_URL` returns HTTP 503 on the root page. Missing
`VM_DEVICE` or missing/non-HTTPS `VM_API` causes Echo attempts to fail without
blocking Telegram. Keep using `--keep-vars` on future deployments to preserve
dashboard Text variables. You may also set these as secrets if preferred, but
the visitor `JITSI_URL` necessarily appears in the served HTML.

### 6.6 Optional scan throttle (`RATE` KV)

```sh
node ./node_modules/wrangler/bin/wrangler.js kv namespace create RATE
```

Copy the returned namespace ID and uncomment/fill the existing KV section:

```toml
[[kv_namespaces]]
binding = "RATE"
id = "YOUR_KV_NAMESPACE_ID"
```

Deploy again with `--keep-vars`. This suppresses repeated scan notifications,
best effort, within 60 seconds. Without `RATE`, every non-bot opening sends a
scan message. Ring limits always use `SESSIONS`, never KV.

## 7. Optional local development

If `.dev.vars` does not exist, copy `.dev.vars.example` to `.dev.vars`. **Do not
overwrite an existing file containing your credentials.** Fill it locally:

```dotenv
TG_TOKEN="YOUR_TELEGRAM_BOT_TOKEN"
TG_CHAT_ID="YOUR_PRIVATE_CHAT_OR_GROUP_ID"
VM_TOKEN="YOUR_VOICE_MONKEY_TOKEN"
JITSI_HOST_URL="YOUR_PRIVATE_HTTPS_MODERATOR_URL"
VM_DEVICE="YOUR_SPEAKER_DEVICE_ID"
VM_API="https://api-v3.voicemonkey.io/announce"
JITSI_URL="YOUR_PUBLIC_HTTPS_VISITOR_URL"
```

This file is gitignored and is not automatically uploaded as production secrets.
The example file must remain empty of real credentials. Local configuration must
include all three Text-variable values too; Cloudflare's production variables
are not automatically copied into `.dev.vars`.

```sh
npm run dev
```

Wrangler supplies local Durable Object storage. **Local scans/rings still contact
real Telegram/Voice Monkey services if you supply real credentials**; use a test
bot/Speaker if you do not want to notify residents. Automated tests mock those
external services, and bundle tests perform deployment dry runs only.

## 8. Verify everything before publishing the QR code

1. Check the session endpoint (no Telegram/Alexa notification is sent):

   ```sh
   curl -i https://plain-rain-8c0b.maioundeluz.workers.dev/session
   ```

   Expect HTTP 200 with `ok: true`, `remaining: 5` for a fresh session, and expiry
   timestamps. Curl without a cookie creates a different session from your browser.
2. Open the **root URL** on a phone:
   `https://plain-rain-8c0b.maioundeluz.workers.dev/`. Expect localized remaining-ring
   feedback and one silent Telegram scan message; no Echo announcement.
3. Tap Ring. Confirm three Telegram notifications and three Echo announcements,
   approximately ten seconds apart, and a Jitsi call opening promptly. These are
   best-effort notification attempts; third-party delivery is not guaranteed.
4. Tap Telegram's **Répondre (Jitsi)** button. Confirm that you become moderator
   in the **same meeting**. A management-page stop may be intentional (section 5.2).
5. Test an optional name and an empty name, camera/microphone permission, Safari
   on iPhone and Chrome on Android, and Telegram's in-app versus external browser.
6. Check French, English, Italian, and unsupported-language fallback; a 375px
   screen; and both light/dark modes.
7. Verify the cooldown, remaining quota, refresh/back navigation, the fifth ring,
   rejected sixth ring, and reset after ten minutes. Each accepted ring produces
   three real alerts; do not do quota testing unexpectedly in an occupied home.
8. Generate a QR code for the **Worker root URL**, not `/session`, Jitsi, or a
   moderator link. If using an online QR generator, provide only that public root
   URL. Scan the printed QR code over mobile data before mounting it on the door.

## 9. Troubleshooting

| Symptom | Check |
|---|---|
| Wrangler reports Node 20 but `node --version` shows 22 | Run Wrangler directly using the `node ./node_modules/wrangler/bin/wrangler.js ...` commands above; inspect PATH with `type -a node npm npx`. |
| Root page returns 503 Doorbell configuration unavailable | Set `JITSI_URL` to the HTTPS visitor invitation URL on the correct Worker/environment. |
| `/session` returns 503 `session_unavailable` | Correct Worker/account/environment; `SESSIONS` is a Durable Object binding to `DoorbellSession`; migration deployed. The same response also covers storage/runtime failures. |
| Page stays on Loading session | Hard-refresh after deploying the bundle-safe source; inspect browser Console and Network `/session`. Test the root URL directly in Safari/Chrome. |
| `/session` works in curl but not the page | Compare exact hosts and browser response; curl has a separate cookie/session. Check timeouts, browser JavaScript errors, and stale page versions. |
| No Telegram scan or ring message | `TG_TOKEN`, `TG_CHAT_ID`, bot Start/group membership, permissions; chat/phone notification settings. A scan is silent by design. |
| Scan works but Telegram ring message fails | Check `JITSI_HOST_URL` is present and HTTPS: the ring button needs it, while scans do not. |
| No Alexa announcement | Test the Speaker in Voice Monkey; verify `VM_DEVICE` ID, `VM_TOKEN`, skill linking, enabled Alexa routine/event, Skills action, selected From Echo, volume/DND, and API quota. |
| Telegram opens copy-link controls and Join as moderator | You stored the organizer URL. Use its button, or a tested direct `moderatorUrl`; see section 5.2. |
| You join Jitsi as a visitor or in another room | Visitor and moderator links were interchanged or generated for different meetings. Do not modify token/query parameters. |
| Jitsi login works outside Telegram only | Open the link in the logged-in Safari/Chrome browser; Telegram's embedded browser may not share cookies or permissions. |
| Ring button is disabled | Read the localized cooldown/quota/reset message; five accepted rings per ten-minute cookie session. |

Watch logs while reproducing a problem:

```sh
node ./node_modules/wrangler/bin/wrangler.js tail
```

External-service logs deliberately omit credentials and visitor data. Session
exceptions currently return a generic 503, so logs may not expose the precise
cause. Do not share tokens, moderator URLs, cookies, or secret-bearing API responses
when requesting help. If a token leaks, rotate it at its provider and update the
Cloudflare secret.

## 10. Limits, tests, and references

The quota is per essential browser cookie, not verified human identity. Clearing
cookies or switching browsers creates another session. Only temporary counts and
timestamps are stored; visitor names are not persisted by the Worker. Telegram
receives the name as part of its message. Background alerts do not stop when you
answer and are not a guaranteed durable delivery queue.

`npm test` includes session/cooldown/concurrency, notification failure isolation,
and both normal and minified Wrangler bundle tests. Those tests execute the
actual served browser script to catch loading failures. Full behavior: `SPEC.md`.

Provider references (interfaces and service requirements can change):

- [Telegram: creating a bot](https://core.telegram.org/bots/tutorial#obtain-your-bot-token)
- [Telegram Bot API](https://core.telegram.org/bots/api#getupdates)
- [Voice Monkey: enable the skill](https://voicemonkey.io/docs/getting-started/enable-skill.html)
- [Voice Monkey: create a Speaker and Alexa routine](https://voicemonkey.io/docs/getting-started/add-device.html)
- [Voice Monkey: API tokens/authentication](https://voicemonkey.io/docs/api/authentication.html)
- [Voice Monkey: announcement API](https://voicemonkey.io/docs/api/announcement.html)
- [Jitsi Moderated Meetings](https://moderated.jitsi.net/)
- [Cloudflare Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
- [Cloudflare Durable Object migrations](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/)
