import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("dashboard is demo-only and provides Supabase account access", async () => {
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const app = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(html, /FXBot/);
  assert.match(html, /DEMO ONLY/);
  assert.match(html, /Create account/);
  assert.match(html, /Awaiting MT5 demo connection/);
  assert.match(html, /live trading is disabled/i);
  assert.match(app, /sb_publishable_/);
  assert.match(app, /signInWithPassword/);
  assert.match(app, /signUp/);
  assert.match(app, /bot_settings/);
  assert.match(app, /live_trading_enabled: false/);
});
