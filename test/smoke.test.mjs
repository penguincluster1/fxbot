import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

 test("dashboard clearly identifies the demo-only prototype", async () => {
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  assert.match(html, /FXBot/);
  assert.match(html, /DEMO ONLY/);
  assert.match(html, /not connected/i);
  assert.match(html, /₦10,000/);
});
