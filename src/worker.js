// Sonnette QR — Cloudflare Worker, no runtime dependencies.
// Secrets: VM_TOKEN, TG_TOKEN, TG_CHAT_ID, JITSI_HOST_URL (moderator link).
// Text environment variables: VM_DEVICE, VM_API, JITSI_URL (visitor link).
// Required Durable Object binding: SESSIONS. Optional scan throttle: RATE KV.
const COOLDOWN_SECONDS = 60;
const SESSION_SECONDS = 600;
const MAX_RINGS = 5;
const ALERT_COUNT = 3;
const ALERT_INTERVAL_MS = 10_000;
const COOKIE_NAME = "doorbell_session";

const TRANSLATIONS = {
  it: {
    title: "Campanello", welcome: "Benvenuto", description: "Premi il pulsante per avvisare i residenti e aprire una videochiamata.",
    name: "Il tuo nome (facoltativo)", ring: "Suona", ringing: "Chiamata in corso…", visitor: "Visitatore",
    privacy: "Il nome viene usato solo per questa chiamata e non viene conservato. Un cookie tecnico identifica la sessione di 10 minuti.",
    policy: "Ogni chiamata invia 3 avvisi, a 10 secondi di distanza. Massimo 5 chiamate in 10 minuti.",
    remaining: "Chiamate disponibili: {remaining}/5. La sessione si azzera tra {time}.",
    limit: "Hai raggiunto il limite di 5 chiamate. Potrai suonare di nuovo tra {time}.",
    cooldown: "Attendi {time} prima di suonare di nuovo.",
    accepted: "I 3 avvisi sono programmati. Apertura della videochiamata…", loading: "Caricamento della sessione…",
    error: "Impossibile verificare la sessione. Riprova.", retry: "Riprova", video: "Apri la videochiamata",
  },
  fr: {
    title: "Sonnette", welcome: "Bienvenue", description: "Appuyez sur le bouton pour prévenir les habitants et ouvrir une visio.",
    name: "Votre nom (facultatif)", ring: "Sonner", ringing: "Sonnerie en cours…", visitor: "Visiteur",
    privacy: "Le nom est utilisé uniquement pour cette sonnerie et n’est pas conservé. Un cookie technique identifie la session de 10 minutes.",
    policy: "Chaque sonnerie envoie 3 alertes espacées de 10 secondes. Maximum 5 sonneries en 10 minutes.",
    remaining: "Sonneries restantes : {remaining}/5. La session se réinitialise dans {time}.",
    limit: "La limite de 5 sonneries est atteinte. Vous pourrez sonner à nouveau dans {time}.",
    cooldown: "Patientez {time} avant de sonner à nouveau.",
    accepted: "Les 3 alertes sont programmées. Ouverture de la visio…", loading: "Chargement de la session…",
    error: "Impossible de vérifier la session. Réessayez.", retry: "Réessayer", video: "Ouvrir la visio",
  },
  en: {
    title: "Doorbell", welcome: "Welcome", description: "Press the button to notify the residents and open a video call.",
    name: "Your name (optional)", ring: "Ring", ringing: "Ringing…", visitor: "Visitor",
    privacy: "Your name is used only for this ring and is not stored. An essential cookie identifies the 10-minute session.",
    policy: "Each ring sends 3 alerts, 10 seconds apart. Maximum 5 rings in 10 minutes.",
    remaining: "Rings remaining: {remaining}/5. The session resets in {time}.",
    limit: "You have reached the limit of 5 rings. You can ring again in {time}.",
    cooldown: "Wait {time} before ringing again.",
    accepted: "The 3 alerts are scheduled. Opening the video call…", loading: "Loading session…",
    error: "Unable to check the session. Please try again.", retry: "Try again", video: "Open video call",
  },
};

export function selectLanguage(languages) {
  for (const language of languages) {
    const base = String(language).toLowerCase().split(/[-_]/)[0];
    if (["it", "fr", "en"].includes(base)) return base;
  }
  return "it";
}

function requestLanguage(request) {
  const preferences = (request.headers.get("Accept-Language") || "").split(",")
    .map((entry) => {
      const [language, ...parameters] = entry.trim().split(";");
      const quality = parameters.find((parameter) => parameter.trim().startsWith("q="));
      return { language, quality: quality ? Number(quality.trim().slice(2)) : 1 };
    })
    .filter((entry) => entry.quality > 0 && entry.quality <= 1)
    .sort((a, b) => b.quality - a.quality);
  return selectLanguage(preferences.map((entry) => entry.language));
}

// Keep browser code as literal text: serializing bundled functions with toString()
// would leak Wrangler/esbuild helpers (such as __name) into the visitor's browser.
const VISITOR_SCRIPT = String.raw`function visitorScript(translations, jitsi) {
  function selectLanguage(languages) {
    for (const language of languages) {
      const base = String(language).toLowerCase().split(/[-_]/)[0];
      if (["it", "fr", "en"].includes(base)) return base;
    }
    return "it";
  }
  const t = translations[selectLanguage(navigator.languages?.length ? navigator.languages : [navigator.language])];
  document.documentElement.lang = selectLanguage(navigator.languages?.length ? navigator.languages : [navigator.language]);
  document.title = t.title;
  for (const element of document.querySelectorAll("[data-text]")) element.textContent = t[element.dataset.text];
  const name = document.getElementById("nom");
  name.placeholder = t.name;
  name.setAttribute("aria-label", t.name);
  const btn = document.getElementById("btn");
  const status = document.getElementById("status");
  const feedback = document.getElementById("feedback");
  const video = document.getElementById("video");
  status.textContent = t.loading;
  let session;
  let busy = false;
  let refreshing = false;
  const formatTime = (ms) => {
    const seconds = Math.max(0, Math.ceil(ms / 1000));
    return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
  };
  const text = (key, values) => t[key].replace(/\{(\w+)\}/g, (_, key) => values[key]);
  function render() {
    if (!session) return;
    const now = Date.now();
    const reset = session.expiresAt - now;
    const cooldown = session.nextRingAt - now;
    status.textContent = text(session.remaining === 0 ? "limit" : "remaining", {
      remaining: session.remaining, time: formatTime(reset),
    });
    if (!busy) {
      btn.disabled = session.remaining === 0 || cooldown > 0;
      btn.textContent = cooldown > 0 && session.remaining > 0
        ? text("cooldown", { time: formatTime(cooldown) }) : t.ring;
    }
    if (reset <= 0 && !busy) loadSession();
  }
  async function loadSession() {
    if (refreshing) return;
    refreshing = true;
    btn.disabled = true;
    try {
      const response = await fetch("/session", { cache: "no-store", signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw new Error("Session unavailable");
      session = await response.json();
      feedback.textContent = "";
      render();
    } catch {
      session = undefined;
      status.textContent = t.error;
      btn.textContent = t.retry;
      btn.disabled = false;
    } finally {
      refreshing = false;
    }
  }
  function videoUrl() {
    const url = new URL(jitsi);
    url.hash = "config.prejoinPageEnabled=false&config.disableDeepLinking=true&userInfo.displayName=" +
      encodeURIComponent(JSON.stringify(name.value.trim() || t.visitor));
    return url.href;
  }
  btn.addEventListener("click", async () => {
    if (busy) return;
    if (!session) return loadSession();
    busy = true;
    btn.disabled = true;
    btn.textContent = t.ringing;
    let openVideo = false;
    try {
      const response = await fetch("/ring", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ nom: name.value.trim() }), signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error("Ring unavailable");
      const result = await response.json();
      session = result;
      openVideo = !result.skipped || result.reason === "cooldown";
      feedback.textContent = result.skipped ? "" : t.accepted;
    } catch {
      // Preserve access to the call even if the network fails; never claim alerts succeeded.
      feedback.textContent = t.error;
      openVideo = true;
    }
    busy = false;
    render();
    if (openVideo) {
      const url = videoUrl();
      video.href = url;
      video.hidden = false;
      busy = true;
      btn.disabled = true;
      // Briefly show the updated quota before navigating away.
      setTimeout(() => { window.location.href = url; }, 1500);
    }
  });
  video.href = videoUrl();
  name.addEventListener("input", () => { video.href = videoUrl(); });
  loadSession();
  setInterval(render, 1000);
  // Back navigation may restore this page from the browser's history cache.
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) { busy = false; loadSession(); }
  });
}`;

function httpsUrl(value, name) {
  if (typeof value !== "string" || !value.trim()) throw new Error(name + " must be an HTTPS URL");
  const url = new URL(value);
  if (url.protocol !== "https:") throw new Error(name + " must be an HTTPS URL");
  return url.href;
}

export function renderPage(language, jitsiUrl) {
  const t = TRANSLATIONS[language];
  const visitorUrl = httpsUrl(jitsiUrl, "JITSI_URL");
  return `<!doctype html>
<html lang="${language}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${t.title}</title>
<style>
  :root { --bg:#f6f6f4; --fg:#1d1d1b; --card:#ffffff; --accent:#d9480f; --muted:#6b6b66; }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#161615; --fg:#f2f2ee; --card:#232321; --accent:#ff8a4c; --muted:#a3a39c; }
  }
  * { box-sizing:border-box; }
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
    background:var(--bg); color:var(--fg); font-family:system-ui,-apple-system,sans-serif; padding:20px; }
  main { width:100%; max-width:380px; background:var(--card); border-radius:20px; padding:28px 24px; text-align:center; }
  h1 { margin:0 0 8px; font-size:1.5rem; }
  p { margin:0 0 20px; color:var(--muted); font-size:.95rem; line-height:1.4; }
  input { width:100%; padding:14px; font-size:1rem; border-radius:12px; border:1px solid var(--muted);
    background:transparent; color:var(--fg); margin-bottom:14px; }
  button { width:100%; min-height:52px; padding:16px; font-size:1.1rem; font-weight:600; border:0;
    border-radius:12px; background:var(--accent); color:#fff; cursor:pointer; }
  button:disabled { opacity:.6; cursor:default; }
  small { display:block; margin-top:14px; color:var(--muted); font-size:.8rem; }
  #status, #feedback { margin:14px 0 0; }
  a { color:var(--accent); display:block; padding:14px; }
  [hidden] { display:none; }
</style>
</head>
<body>
<main>
  <h1>🔔 <span data-text="welcome">${t.welcome}</span></h1>
  <p data-text="description">${t.description}</p>
  <input id="nom" type="text" maxlength="30" placeholder="${t.name}" aria-label="${t.name}" autocomplete="given-name">
  <button id="btn" disabled data-text="ring">${t.ring}</button>
  <p id="status" role="status" aria-live="polite">${t.loading}</p>
  <p id="feedback" role="status" aria-live="polite"></p>
  <a id="video" data-text="video" hidden>${t.video}</a>
  <small data-text="policy">${t.policy}</small>
  <small data-text="privacy">${t.privacy}</small>
  <noscript>JavaScript is required / JavaScript requis / JavaScript necessario.</noscript>
</main>
<script>(${VISITOR_SCRIPT})(${JSON.stringify(TRANSLATIONS)}, ${JSON.stringify(visitorUrl).replace(/</g, "\\u003c")});</script>
</body>
</html>`;
}

export function cleanName(raw) {
  if (typeof raw !== "string") return "";
  return Array.from(raw.replace(/[^\p{L}\p{N} '’-]/gu, "").trim()).slice(0, 30).join("");
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

// Atomic storage transactions prevent concurrent requests from exceeding the quota.
export class DoorbellSession {
  constructor(state) { this.state = state; }

  async fetch(request) {
    const ring = request.method === "POST";
    const result = await this.state.storage.transaction(async (storage) => {
      const now = Date.now();
      let session = await storage.get("session");
      if (!session || session.expiresAt <= now) {
        session = { count: 0, expiresAt: now + SESSION_SECONDS * 1000, nextRingAt: 0 };
      }
      let reason;
      if (ring) {
        if (session.count >= MAX_RINGS) reason = "limit";
        else if (session.nextRingAt > now) reason = "cooldown";
        else { session.count++; session.nextRingAt = now + COOLDOWN_SECONDS * 1000; }
      }
      await storage.put("session", session);
      await storage.setAlarm(session.expiresAt);
      return {
        ok: true, remaining: MAX_RINGS - session.count, expiresAt: session.expiresAt,
        nextRingAt: session.nextRingAt,
        ...(reason ? { skipped: true, reason } : {}),
      };
    });
    return json(result);
  }

  async alarm() {
    await this.state.storage.transaction(async (storage) => {
      const session = await storage.get("session");
      if (session && session.expiresAt <= Date.now()) await storage.delete("session");
      else if (session) await storage.setAlarm(session.expiresAt);
    });
  }
}

async function announceOnEcho(env, text) {
  const apiUrl = httpsUrl(env.VM_API, "VM_API");
  if (typeof env.VM_DEVICE !== "string" || !env.VM_DEVICE.trim()) throw new Error("VM_DEVICE is required");
  const res = await fetch(apiUrl, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.VM_TOKEN}` },
    body: JSON.stringify({ device: env.VM_DEVICE.trim(), speech: text, language: "fr-FR",
      chime: "soundbank://soundlibrary/alarms/beeps_and_bloops/boing_01" }),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error("Voice Monkey: " + res.status);
  const body = await res.json();
  if (body.success !== true) throw new Error("Voice Monkey: unsuccessful response");
}

function parisTime() {
  return new Date().toLocaleTimeString("fr-FR", {
    hour: "2-digit", minute: "2-digit", timeZone: "Europe/Paris",
  });
}

async function sendTelegram(env, message) {
  const res = await fetch(`https://api.telegram.org/bot${env.TG_TOKEN}/sendMessage`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: env.TG_CHAT_ID, ...message }), signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error("Telegram: " + res.status);
  const body = await res.json();
  if (body.ok !== true) throw new Error("Telegram: unsuccessful response");
}

async function notifyTelegram(env, nom, alert) {
  const hostUrl = new URL(env.JITSI_HOST_URL);
  if (hostUrl.protocol !== "https:") throw new Error("JITSI_HOST_URL must use HTTPS");
  const hash = new URLSearchParams(hostUrl.hash.slice(1));
  hash.set("config.disableDeepLinking", "true");
  hostUrl.hash = hash.toString();
  await sendTelegram(env, {
    text: `🔔 Sonnette à ${parisTime()} (alerte ${alert}/${ALERT_COUNT})\nVisiteur : ${nom || "(nom non indiqué)"}`,
    disable_notification: false,
    reply_markup: { inline_keyboard: [[{ text: "📹 Répondre (Jitsi)", url: hostUrl.href }]] },
  });
}

function logFailure(service) {
  // Do not log fetch exceptions: they may contain token-bearing URLs or visitor data.
  console.error(service + " notification failed");
}

export async function ringAlerts(env, nom, delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))) {
  const phrase = nom ? `${nom} sonne à la porte` : "Quelqu'un sonne à la porte";
  await Promise.all(Array.from({ length: ALERT_COUNT }, async (_, index) => {
    if (index) await delay(index * ALERT_INTERVAL_MS);
    const results = await Promise.allSettled([
      announceOnEcho(env, phrase), notifyTelegram(env, nom, index + 1),
    ]);
    results.forEach((result, service) => {
      if (result.status === "rejected") logFailure(service === 0 ? "Voice Monkey" : "Telegram");
    });
  }));
}

async function notifyScan(env) {
  try {
    if (env.RATE) {
      if (await env.RATE.get("scan")) return;
      await env.RATE.put("scan", "1", { expirationTtl: COOLDOWN_SECONDS });
    }
    await sendTelegram(env, {
      text: `👀 QR scanné à ${parisTime()}, quelqu'un est sur la page`, disable_notification: true,
    });
  } catch { logFailure("Telegram scan"); }
}

function looksLikeBot(request) {
  return /bot|crawl|spider|preview|slurp|facebookexternalhit|whatsapp|telegram/i
    .test(request.headers.get("User-Agent") || "");
}

function sessionId(request) {
  const value = (request.headers.get("Cookie") || "").split(";")
    .map((part) => part.trim()).find((part) => part.startsWith(COOKIE_NAME + "="))?.slice(COOKIE_NAME.length + 1);
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value || "") ? value : null;
}

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (request.method === "GET" && pathname === "/") {
      let page;
      try { page = renderPage(requestLanguage(request), env.JITSI_URL); }
      catch {
        console.error("JITSI_URL configuration invalid");
        return new Response("Doorbell configuration unavailable", {
          status: 503, headers: { "Cache-Control": "no-store" },
        });
      }
      if (!looksLikeBot(request)) ctx.waitUntil(notifyScan(env));
      const headers = { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" };
      if (!sessionId(request)) {
        headers["Set-Cookie"] = `${COOKIE_NAME}=${crypto.randomUUID()}; Max-Age=${SESSION_SECONDS}; Path=/; HttpOnly; Secure; SameSite=Strict`;
      }
      return new Response(page, { headers });
    }

    if ((request.method === "GET" && pathname === "/session") || (request.method === "POST" && pathname === "/ring")) {
      // A page left open past cookie expiry can obtain a new window without reloading.
      const id = sessionId(request) || (request.method === "GET" ? crypto.randomUUID() : null);
      if (!id) return json({ ok: false, reason: "session_required" }, 400);
      if (!env.SESSIONS) return json({ ok: false, reason: "session_unavailable" }, 503);
      const origin = request.headers.get("Origin");
      if (request.method === "POST" && origin && origin !== new URL(request.url).origin) {
        return json({ ok: false, reason: "invalid_origin" }, 403);
      }
      let result;
      try {
        const stub = env.SESSIONS.get(env.SESSIONS.idFromName(id));
        const response = await stub.fetch("https://session.internal/", { method: request.method });
        if (!response.ok) throw new Error("Session unavailable");
        result = await response.json();
      } catch { return json({ ok: false, reason: "session_unavailable" }, 503); }
      if (request.method === "POST" && !result.skipped) {
        let nom = "";
        try { nom = cleanName((await request.json())?.nom); } catch { /* optional name */ }
        ctx.waitUntil(ringAlerts(env, nom));
      }
      const response = json(result);
      response.headers.set("Set-Cookie", `${COOKIE_NAME}=${id}; Max-Age=${Math.max(1, Math.ceil((result.expiresAt - Date.now()) / 1000))}; Path=/; HttpOnly; Secure; SameSite=Strict`);
      return response;
    }
    return new Response("Not found", { status: 404 });
  },
};
