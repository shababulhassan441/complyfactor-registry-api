import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { fileStore, load, parseCsv, refresh } from "./registries.mjs";

const fakeStore = (initial = {}) => {
  const blobs = new Map(Object.entries(initial));
  return {
    blobs,
    get: async (key) => blobs.get(key) ?? null,
    set: async (key, value) => void blobs.set(key, value)
  };
};

const bocResponse = () =>
  Response.json({ accounts: { registered: [{ id: 1, extra: "dropped" }] } });

const down = async () => new Response("down", { status: 503 });

const hoursAgo = (hours) =>
  new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();

test("parseCsv handles BOM, quotes, CRLF and blank rows", () => {
  const csv = '﻿name,city\r\n"Acme, Inc.","Say ""hi"""\r\n\r\nBeta,Ottawa';
  assert.deepEqual(parseCsv(csv), [
    { name: "Acme, Inc.", city: 'Say "hi"' },
    { name: "Beta", city: "Ottawa" }
  ]);
});

test("fileStore survives a restart and returns null when empty", async () => {
  const dir = join(await mkdtemp(join(tmpdir(), "registries-")), "nested");

  assert.equal(await fileStore(dir).get("boc"), null);
  await fileStore(dir).set("boc", { rows: [1] });
  assert.deepEqual(await fileStore(dir).get("boc"), { rows: [1] });
});

test("load serves a fresh cache without fetching", async () => {
  globalThis.fetch = () => assert.fail("should not fetch");
  const cached = { synced: hoursAgo(1), data: 1 };

  assert.deepEqual(await load(fakeStore({ boc: cached }), "boc"), cached);
});

const settle = () => new Promise(setImmediate);

test("load serves an expired copy at once and refreshes behind it", async () => {
  globalThis.fetch = async () => Response.json([{ name: "Acme" }]);
  const cached = { synced: hoursAgo(8 * 24), rows: [] };
  const store = fakeStore({ fintrac: cached });

  assert.deepEqual(await load(store, "fintrac"), { ...cached, stale: true });

  await settle();
  const fresh = await load(store, "fintrac");
  assert.deepEqual(fresh.rows, [{ name: "Acme" }]);
  assert.ok(fresh.synced > hoursAgo(1));
  assert.equal(fresh.stale, undefined);
});

test("during an outage load stays stale and does not retry every request", async () => {
  let calls = 0;
  globalThis.fetch = () => (calls++, down());
  const cached = { synced: hoursAgo(25), data: "old" };
  const store = fakeStore({ boc: cached });

  assert.deepEqual(await load(store, "boc"), { ...cached, stale: true });
  await settle();
  assert.deepEqual(await load(store, "boc"), { ...cached, stale: true });
  await settle();

  assert.equal(calls, 1);
  assert.equal(store.blobs.get("boc"), cached);
});

test("an empty answer from a regulator does not replace the cache", async () => {
  globalThis.fetch = async () => Response.json({ unexpected: true });
  const cached = { synced: hoursAgo(1), data: "good" };
  const store = fakeStore({ boc: cached });

  await assert.rejects(refresh(store, "boc"), /no registered accounts/);
  assert.equal(store.blobs.get("boc"), cached);
});

test("load reports an error when there is nothing cached", async () => {
  globalThis.fetch = down;

  assert.deepEqual(await load(fakeStore(), "boc"), {
    error: "Error: BoC 503",
    synced: null
  });
});

test("concurrent refreshes share one fetch", async () => {
  let calls = 0;
  globalThis.fetch = async () => (calls++, bocResponse());
  const store = fakeStore();

  await Promise.all([refresh(store, "boc"), refresh(store, "boc")]);

  assert.equal(calls, 1);
});
