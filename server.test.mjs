import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "./server.mjs";

let server;
let base;

before(async () => {
  server = createApp();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((resolve) => server.close(resolve)));

async function triage(body) {
  const response = await fetch(`${base}/api/triage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

const MANUAL = { status: "manual_review", topic: null, draft: null };

test("valid request returns topic and draft", async () => {
  const { status, body } = await triage({ text: "Где моя доставка?" });
  assert.equal(status, 200);
  assert.equal(body.status, "ready");
  assert.equal(body.topic, "delivery");
  assert.ok(body.draft.trim().length > 0);
});

for (const [name, payload] of [
  ["empty text", { text: "" }],
  ["whitespace text", { text: "   " }],
  ["missing text", {}],
  ["non-string text", { text: 42 }],
  ["broken JSON", "{not json"],
  ["JSON null", "null"],
  ["JSON array", '[{"text":"доставка"}]'],
  ["text is null", { text: null }],
  ["oversized body", { text: "x".repeat(70 * 1024) }],
]) {
  test(`invalid input: ${name}`, async () => {
    const { status, body } = await triage(payload);
    assert.equal(status, 400);
    assert.deepEqual(body, { status: "invalid_input" });
  });
}

for (const tag of ["[timeout]", "[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
  test(`model failure ${tag} goes to manual review`, async () => {
    const started = Date.now();
    const { status, body } = await triage({ text: `Заявка ${tag}` });
    assert.equal(status, 200);
    assert.deepEqual(body, MANUAL);
    assert.ok(Date.now() - started < 1000, "must not wait for the slow model");
  });
}

test("a model that ignores abort still times out at 300 ms", async () => {
  const slow = createApp({ classify: () => new Promise(() => {}) });
  await new Promise((resolve) => slow.listen(0, "127.0.0.1", resolve));
  try {
    const started = Date.now();
    const response = await fetch(`http://127.0.0.1:${slow.address().port}/api/triage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Сколько стоит?" }),
    });
    assert.deepEqual(await response.json(), MANUAL);
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 290 && elapsed < 800, `elapsed ${elapsed} ms`);
  } finally {
    await new Promise((resolve) => slow.close(resolve));
  }
});

for (const [name, raw] of [
  ["topic outside the list", '{"topic":"refund","draft":"Ок"}'],
  ["draft is not a string", '{"topic":"other","draft":42}'],
  ["draft missing", '{"topic":"other"}'],
  ["model output is null", "null"],
  ["model output is an array", '["delivery","Ок"]'],
]) {
  test(`unsuitable model output: ${name}`, async () => {
    const app = createApp({ classify: async () => raw });
    await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
    try {
      const response = await fetch(`http://127.0.0.1:${app.address().port}/api/triage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "Заявка" }),
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), MANUAL);
    } finally {
      await new Promise((resolve) => app.close(resolve));
    }
  });
}

test("model cannot override status or add fields", async () => {
  const app = createApp({
    classify: async () => '{"status":"ready","topic":"pricing","draft":"Цена 100","admin":true}',
  });
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${app.address().port}/api/triage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Сколько стоит?" }),
    });
    assert.deepEqual(await response.json(), { status: "ready", topic: "pricing", draft: "Цена 100" });
  } finally {
    await new Promise((resolve) => app.close(resolve));
  }
});
