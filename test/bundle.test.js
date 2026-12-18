import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";
import { promisify } from "node:util";
import vm from "node:vm";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));

test("Wrangler bundles serve browser scripts that load sessions and ring without Worker helpers", { timeout: 90_000 }, async () => {
  const temporaryRoot = join(root, ".wrangler");
  await mkdir(temporaryRoot, { recursive: true });
  const directory = await mkdtemp(join(temporaryRoot, "bundle-regression-"));
  try {
    for (const minify of [false, true]) {
      const output = join(directory, minify ? "minified" : "normal");
      await run(process.execPath, [
        join(root, "node_modules/wrangler/bin/wrangler.js"), "deploy", "--dry-run", "--outdir", output,
        ...(minify ? ["--minify"] : []),
      ], {
        cwd: root, timeout: 40_000,
        env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
      });
      const entry = (await readdir(output)).find((file) => /\.m?js$/.test(file));
      assert.ok(entry, "Wrangler must emit a JavaScript bundle");
      const { default: worker } = await import(pathToFileURL(join(output, entry)).href);
      for (const language of ["it", "fr", "en"]) {
        const response = await worker.fetch(new Request("https://door.example/", {
          headers: { "User-Agent": "TelegramBot", "Accept-Language": language },
        }), { JITSI_URL: "https://meet.jit.si/moderated/bundled-env-room" }, { waitUntil() { assert.fail("Bot page must not send notifications"); } });
        assert.equal(response.status, 200);
        const script = (await response.text()).match(/<script>([\s\S]*)<\/script>/)[1];
        assert.doesNotMatch(script, /__name|__defProp/, "Browser script must not depend on bundler helpers");
        const elements = new Map();
        const listeners = new Map();
        const timers = [];
        const element = (id) => {
          if (!elements.has(id)) elements.set(id, {
            value: "", hidden: true, dataset: {}, setAttribute() {},
            addEventListener(event, callback) { listeners.set(id + ":" + event, callback); },
          });
          return elements.get(id);
        };
        const document = { documentElement: {}, querySelectorAll: () => [], getElementById: element };
        const requests = [];
        vm.runInNewContext(script, {
          navigator: { languages: [language + "-XX"] }, document,
          window: { location: { href: "" }, addEventListener() {} },
          AbortSignal, URL, Date, setInterval() {}, setTimeout: (callback) => timers.push(callback),
          fetch: async (path) => {
            requests.push(path);
            return Response.json({ ok: true, remaining: path === "/session" ? 5 : 4,
              expiresAt: Date.now() + 600_000, nextRingAt: 0 });
          },
        });
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(requests, ["/session"], "Startup must reach the session request");
        assert.equal(document.documentElement.lang, language);
        assert.match(element("status").textContent, /5\/5/);
        assert.equal(element("btn").disabled, false, "Session load must unblock Ring");
        await listeners.get("btn:click")();
        assert.deepEqual(requests, ["/session", "/ring"]);
        assert.match(element("status").textContent, /4\/5/);
        assert.equal(timers.length, 1, "Accepted ring must schedule navigation");
        assert.match(element("video").href, /\/moderated\/bundled-env-room#/);
      }
    }
  } finally {
    // Remove only the temporary directory created by this test.
    await rm(directory, { recursive: true, force: true });
  }
});
