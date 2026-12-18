import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import worker, { cleanName, DoorbellSession, renderPage, ringAlerts, selectLanguage } from "../src/worker.js";

// Transactional in-memory stand-in; serialize transactions just like DO storage.
function memoryStorage() {
  const values = new Map();
  let queue = Promise.resolve();
  const storage = {
    async get(key) { return structuredClone(values.get(key)); },
    async put(key, value) { values.set(key, structuredClone(value)); },
    async delete(key) { values.delete(key); },
    async setAlarm(value) { storage.alarm = value; },
    transaction(callback) {
      const result = queue.then(() => callback(storage));
      queue = result.catch(() => {});
      return result;
    },
  };
  return storage;
}

function sessionsBinding() {
  const objects = new Map();
  return {
    idFromName(name) { return name; },
    get(id) {
      if (!objects.has(id)) objects.set(id, new DoorbellSession({ storage: memoryStorage() }));
      return { fetch: (url, init) => objects.get(id).fetch(new Request(url, init)) };
    },
  };
}

const cookie = "doorbell_session=12345678-1234-4123-8123-123456789abc";
const visitorUrl = "https://meet.jit.si/moderated/test-visitor-room";
const voiceConfig = { VM_DEVICE: "test-speaker", VM_API: "https://api-v3.voicemonkey.io/announce" };
function request(path, method = "GET", body, headers = {}) {
  return new Request("https://door.example" + path, {
    method, headers: { Cookie: cookie, ...headers }, ...(body === undefined ? {} : { body }),
  });
}

test("languages, sanitization, and generated browser script", () => {
  assert.equal(selectLanguage(["fr-CA", "en-US"]), "fr");
  assert.equal(selectLanguage(["de-DE", "en-GB"]), "en");
  assert.equal(selectLanguage(["IT-it"]), "it");
  assert.equal(selectLanguage(["ja", "de"]), "it");
  assert.equal(selectLanguage([]), "it");
  assert.equal(cleanName(" <b>Élodie</b> 👋 O’Neil-123 "), "bÉlodieb  O’Neil-123");
  for (const value of [undefined, null, {}, 42, ["Alice"]]) assert.equal(cleanName(value), "");
  assert.equal(Array.from(cleanName("𐐀".repeat(40))).length, 30);
  for (const language of ["it", "fr", "en"]) {
    const page = renderPage(language, visitorUrl);
    assert.match(page, new RegExp(`<html lang="${language}">`));
    assert.match(page, /aria-live="polite"/);
    assert.match(page, /prefers-color-scheme: dark/);
    assert.doesNotMatch(page, /VM_TOKEN|TG_TOKEN|JITSI_HOST_URL|<script src=/);
    const script = page.match(/<script>([\s\S]*)<\/script>/)[1];
    new vm.Script(script); // Validate the embedded browser script's syntax.
    const elements = new Map();
    const element = (id) => {
      if (!elements.has(id)) elements.set(id, { value: "", dataset: {}, addEventListener() {}, setAttribute() {} });
      return elements.get(id);
    };
    const document = { documentElement: {}, querySelectorAll: () => [], getElementById: element };
    vm.runInNewContext(script, {
      navigator: { languages: [language + "-XX"] }, document,
      window: { addEventListener() {} }, setInterval() {},
      fetch: () => new Promise(() => {}), AbortSignal, URL, Date,
    });
    assert.equal(document.documentElement.lang, language);
    assert.equal(element("nom").placeholder, { fr: "Votre nom (facultatif)", it: "Il tuo nome (facoltativo)", en: "Your name (optional)" }[language]);
  }
});

test("fixed ten-minute session: cooldown, concurrent limit, expiry, cleanup", async (t) => {
  const originalNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  t.after(() => { Date.now = originalNow; });
  const storage = memoryStorage();
  const session = new DoorbellSession({ storage });
  const call = async (method = "GET") => (await session.fetch(new Request("https://session/", { method }))).json();
  const initial = await call();
  assert.equal(initial.remaining, 5);
  assert.equal(initial.expiresAt, now + 600_000);
  assert.equal(storage.alarm, initial.expiresAt);
  assert.equal((await call("POST")).remaining, 4);
  const cooldown = await call("POST");
  assert.equal(cooldown.reason, "cooldown");
  assert.equal(cooldown.remaining, 4);
  for (let index = 0; index < 3; index++) {
    now += 60_000;
    assert.equal((await call("POST")).remaining, 3 - index);
  }
  now += 60_000;
  const concurrent = await Promise.all(Array.from({ length: 10 }, () => call("POST")));
  assert.equal(concurrent.filter((result) => !result.skipped).length, 1);
  assert.equal(concurrent.filter((result) => result.reason === "limit").length, 9);
  assert.ok(concurrent.every((result) => result.remaining === 0 && result.expiresAt === initial.expiresAt));
  assert.equal((await call()).remaining, 0); // Refresh cannot reset the quota.
  now = initial.expiresAt;
  const fresh = await call("POST");
  assert.equal(fresh.remaining, 4);
  assert.equal(fresh.expiresAt, now + 600_000);
  await session.alarm(); // A stale alarm must not remove a new session.
  assert.ok(await storage.get("session"));
  now = fresh.expiresAt;
  await session.alarm();
  assert.equal(await storage.get("session"), undefined);
});

test("visitor URL comes from each request's environment; missing/unsafe URLs fail closed", async (t) => {
  const originalError = console.error;
  console.error = () => {};
  t.after(() => { console.error = originalError; });
  const ctx = { waitUntil() { assert.fail("Bot/configuration failure must not send scan notifications"); } };
  for (const url of ["https://meet.jit.si/moderated/first-env-room", "https://meet.jit.si/moderated/second-env-room"]) {
    const response = await worker.fetch(request("/", "GET", undefined, { "User-Agent": "TelegramBot" }), { JITSI_URL: url }, ctx);
    assert.equal(response.status, 200);
    const page = await response.text();
    assert.ok(page.includes(url));
    assert.doesNotMatch(page, /alexa-h9mgf|3fae417ff9c2cd784/);
  }
  for (const value of [undefined, "", "not-a-url", "http://meet.jit.si/room", "javascript:alert(1)"]) {
    assert.throws(() => renderPage("it", value));
    const response = await worker.fetch(request("/"), { JITSI_URL: value }, ctx);
    assert.equal(response.status, 503);
    assert.equal(await response.text(), "Doorbell configuration unavailable");
  }
  const page = renderPage("it", "https://meet.jit.si/room?label=</script><script>alert(1)</script>");
  assert.equal((page.match(/<script>/g) || []).length, 1);
});

test("Voice Monkey uses environment endpoint/device, with no fallback and isolated configuration failures", async (t) => {
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  t.after(() => { globalThis.fetch = originalFetch; console.error = originalError; });
  console.error = () => {};
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    return Response.json(String(url).includes("telegram") ? { ok: true } : { success: true });
  };
  const base = { VM_API: "https://voicemonkey.example/custom-announce", VM_DEVICE: "custom-speaker",
    VM_TOKEN: "private-vm-token", JITSI_HOST_URL: "https://meet.jit.si/host" };
  await ringAlerts(base, "", async () => {});
  const echo = calls.filter((call) => !call.url.includes("telegram"));
  assert.equal(echo.length, 3);
  assert.ok(echo.every((call) => call.url === base.VM_API && call.body.device === base.VM_DEVICE));
  for (const invalid of [{ VM_DEVICE: undefined }, { VM_DEVICE: " " }, { VM_API: undefined }, { VM_API: "http://voicemonkey.example" }]) {
    calls.length = 0;
    await ringAlerts({ ...base, ...invalid }, "", async () => {});
    assert.equal(calls.length, 3);
    assert.ok(calls.every((call) => call.url.includes("telegram")), "Invalid Echo config must not block Telegram");
  }
});

test("browser feedback and redirect distinguish acceptance, limit, cooldown, and network failure", async () => {
  for (const scenario of ["accepted", "limit", "cooldown", "failure"]) {
    const elements = new Map();
    const timers = [];
    const listeners = new Map();
    const state = { ok: true, remaining: 5, expiresAt: Date.now() + 600_000, nextRingAt: 0 };
    const element = (id) => {
      if (!elements.has(id)) elements.set(id, {
        value: "", hidden: true, dataset: {}, setAttribute() {},
        addEventListener(event, callback) { listeners.set(id + ":" + event, callback); },
      });
      return elements.get(id);
    };
    const document = { documentElement: {}, querySelectorAll: () => [], getElementById: element };
    const window = { location: { href: "" }, addEventListener() {} };
    let ringCalls = 0;
    const fetch = async (path) => {
      if (path === "/session") return Response.json(state);
      ringCalls++;
      if (scenario === "failure") throw new Error("Offline");
      return Response.json({ ...state, remaining: scenario === "limit" ? 0 : 4,
        ...(scenario === "limit" || scenario === "cooldown" ? { skipped: true, reason: scenario } : {}),
      });
    };
    const script = renderPage("fr", visitorUrl).match(/<script>([\s\S]*)<\/script>/)[1];
    vm.runInNewContext(script, {
      navigator: { languages: ["en-US"] }, document, window, fetch, AbortSignal, URL, Date,
      setInterval() {}, setTimeout: (callback) => timers.push(callback),
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(element("status").textContent, /Rings remaining: 5\/5/);
    assert.equal(element("btn").disabled, false);
    await listeners.get("btn:click")();
    assert.equal(ringCalls, 1);
    if (scenario === "limit") {
      assert.match(element("status").textContent, /limit of 5 rings/);
      assert.equal(element("btn").disabled, true);
      assert.equal(timers.length, 0);
      assert.equal(window.location.href, "");
    } else {
      assert.equal(timers.length, 1);
      assert.equal(element("video").hidden, false);
      assert.match(element("video").href, /config.disableDeepLinking=true/);
      assert.match(decodeURIComponent(element("video").href), /userInfo.displayName="Visitor"/);
      if (scenario === "accepted") {
        assert.match(element("feedback").textContent, /3 alerts are scheduled/);
        assert.match(element("status").textContent, /Rings remaining: 4\/5/);
      }
      if (scenario === "failure") assert.match(element("feedback").textContent, /Unable to check/);
      timers[0]();
      assert.equal(window.location.href, element("video").href);
    }
  }
});

test("three independent alerts per service, delays, host link, and failure isolation", async (t) => {
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  t.after(() => { globalThis.fetch = originalFetch; console.error = originalError; });
  const calls = [];
  const delays = [];
  const errors = [];
  console.error = (...args) => errors.push(args);
  let failVoice = false;
  let failTelegram = false;
  globalThis.fetch = async (url, init) => {
    const voice = String(url).includes("voicemonkey");
    calls.push({ url: String(url), init, body: JSON.parse(init.body) });
    if (voice && failVoice) throw new Error("private name and secret token");
    return Response.json(voice ? { success: true } : { ok: !failTelegram });
  };
  const env = { ...voiceConfig, VM_TOKEN: "secret-vm", TG_TOKEN: "secret-tg", TG_CHAT_ID: "-123", JITSI_HOST_URL: "https://meet.jit.si/host#other=value" };
  await ringAlerts(env, "Élodie", async (ms) => { delays.push(ms); });
  assert.deepEqual(delays, [10_000, 20_000]);
  assert.equal(calls.filter((call) => call.url.includes("voicemonkey")).length, 3);
  const telegram = calls.filter((call) => call.url.includes("telegram"));
  assert.equal(telegram.length, 3);
  assert.deepEqual(telegram.map((call) => call.body.text.match(/alerte (\d)\/3/)[1]).sort(), ["1", "2", "3"]);
  assert.ok(telegram.every((call) => call.body.disable_notification === false && !call.body.parse_mode));
  assert.match(telegram[0].body.reply_markup.inline_keyboard[0][0].url, /other=value&config.disableDeepLinking=true/);
  const voice = calls.find((call) => call.url.includes("voicemonkey"));
  assert.equal(voice.body.speech, "Élodie sonne à la porte");
  assert.equal(voice.body.device, voiceConfig.VM_DEVICE);
  assert.equal(voice.url, voiceConfig.VM_API);
  assert.equal(voice.init.headers.Authorization, "Bearer secret-vm");
  assert.ok(!voice.url.includes("secret-vm"));
  for (const failure of ["voice", "telegram"]) {
    calls.length = 0;
    failVoice = failure === "voice";
    failTelegram = failure === "telegram";
    await ringAlerts(env, "", async () => {});
    assert.equal(calls.length, 6);
    assert.equal(calls.find((call) => call.url.includes("voicemonkey")).body.speech, "Quelqu'un sonne à la porte");
  }
  assert.equal(errors.length, 6);
  assert.ok(errors.every((entry) => !JSON.stringify(entry).includes("secret")));
});

test("routing, browser preferences, silent scans, optional KV, and failures", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(JSON.parse(init.body));
    return Response.json({ ok: true });
  };
  const tasks = [];
  const ctx = { waitUntil: (promise) => tasks.push(promise) };
  const env = { JITSI_URL: visitorUrl, TG_TOKEN: "private-token", TG_CHAT_ID: "123", SESSIONS: sessionsBinding() };
  for (const [header, language] of [["en;q=0.2,fr-CA;q=0.9", "fr"], ["fr;q=0,en;q=0.8", "en"], ["de-DE", "it"]]) {
    const response = await worker.fetch(request("/", "GET", undefined, { "Accept-Language": header, "User-Agent": "TelegramBot" }), env, ctx);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.match(await response.text(), new RegExp(`<html lang="${language}">`));
  }
  assert.equal(tasks.length, 0);
  const page = await worker.fetch(new Request("https://door.example/"), env, ctx);
  assert.match(page.headers.get("Set-Cookie"), /Max-Age=600; Path=\/; HttpOnly; Secure; SameSite=Strict/);
  await Promise.all(tasks);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].disable_notification, true);
  assert.equal(calls[0].reply_markup, undefined);
  const kv = memoryStorage();
  env.RATE = kv;
  await worker.fetch(request("/"), env, ctx);
  await Promise.all(tasks);
  await worker.fetch(request("/"), env, ctx);
  await Promise.all(tasks);
  assert.equal(calls.length, 2); // The second KV-backed scan was suppressed.
  const status = await worker.fetch(request("/session"), env, ctx);
  assert.equal((await status.json()).remaining, 5);
  assert.match(status.headers.get("Set-Cookie"), /HttpOnly; Secure; SameSite=Strict/);
  const renewed = await worker.fetch(new Request("https://door.example/session"), env, ctx);
  assert.equal((await renewed.json()).remaining, 5);
  assert.match(renewed.headers.get("Set-Cookie"), /doorbell_session=/);
  assert.equal((await worker.fetch(new Request("https://door.example/ring", { method: "POST" }), env, ctx)).status, 400);
  assert.equal((await worker.fetch(request("/ring", "POST"), {}, ctx)).status, 503);
  assert.equal((await worker.fetch(request("/ring", "POST", "{}", { Origin: "https://evil.example" }), env, ctx)).status, 403);
  assert.equal((await worker.fetch(request("/unknown"), env, ctx)).status, 404);
  assert.equal((await worker.fetch(request("/ring"), env, ctx)).status, 404);
  const failed = { SESSIONS: { idFromName: (id) => id, get() { throw new Error("storage failure"); } } };
  assert.equal((await worker.fetch(request("/ring", "POST"), failed, ctx)).status, 503);
});

test("ring responds before notification completion; invalid JSON is safe; cooldown schedules nothing", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  // Resolve only notification timers immediately, so this test does not take 20 seconds.
  const originalTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (callback, ms, ...args) => originalTimeout(callback, ms >= 10_000 ? 0 : ms, ...args);
  t.after(() => { globalThis.setTimeout = originalTimeout; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(JSON.parse(init.body));
    await gate;
    return Response.json(String(url).includes("voicemonkey") ? { success: true } : { ok: true });
  };
  const env = { ...voiceConfig, SESSIONS: sessionsBinding(), JITSI_HOST_URL: "https://meet.jit.si/host" };
  const tasks = [];
  const ctx = { waitUntil: (task) => tasks.push(task) };
  const response = await worker.fetch(request("/ring", "POST", "not JSON"), env, ctx);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).remaining, 4);
  assert.equal(tasks.length, 1);
  const second = await worker.fetch(request("/ring", "POST", "null"), env, ctx);
  assert.equal((await second.json()).reason, "cooldown");
  assert.equal(tasks.length, 1);
  release();
  await Promise.all(tasks);
  assert.equal(calls.length, 6);
  assert.ok(calls.filter((call) => call.speech).every((call) => call.speech === "Quelqu'un sonne à la porte"));
});
