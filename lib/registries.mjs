/**
 * Registry logic: fetching the regulator feeds and caching them on disk.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

const SRC = {
  boc: "https://www.bankofcanada.ca/rps-api/cif2/accounts/list",
  fintracJson: "https://fintrac-canafe.canada.ca/msb-esm/list.json",
  fintracCsv: "https://fintrac-canafe.canada.ca/msb-esm/reg-eng.csv"
};

// Set REGISTRY_USER_AGENT to add a contact address for the regulators.
const UA =
  process.env.REGISTRY_USER_AGENT ||
  "ComplyFactor-RegistryMirror/1.0 (+https://complyfactor.com/registry-search)";

// Generous: the FINTRAC JSON feed is ~8 MB and has been seen to take 100 s.
const FETCH_TIMEOUT_MS = 180_000;

export const DAY_MS = 24 * 60 * 60 * 1000;

const REGISTRIES = {
  boc: { ttl: DAY_MS, fetcher: fetchBoc },
  fintrac: { ttl: 7 * DAY_MS, fetcher: fetchFintrac }
};

export const KEYS = Object.keys(REGISTRIES);

/**
 * JSON files on disk, mirrored in memory so requests do not re-read them.
 */
export function fileStore(dir) {
  const memory = new Map();
  const file = (key) => join(dir, `${key}.json`);

  return {
    async get(key) {
      if (!memory.has(key)) {
        try {
          memory.set(key, JSON.parse(await readFile(file(key), "utf8")));
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          return null;
        }
      }

      return memory.get(key);
    },

    async set(key, value) {
      memory.set(key, value);

      // Write then rename, so a crash never leaves a half-written file.
      await mkdir(dir, { recursive: true });
      await writeFile(`${file(key)}.tmp`, JSON.stringify(value));
      await rename(`${file(key)}.tmp`, file(key));
    }
  };
}

const inflight = new Map();

/**
 * Fetch one registry from its regulator and cache it.
 * Throws if the regulator is unreachable; the cached copy is left untouched.
 * Concurrent calls for the same registry share one fetch.
 */
export function refresh(store, key) {
  if (!inflight.has(key)) {
    inflight.set(
      key,
      (async () => {
        const data = {
          ...(await REGISTRIES[key].fetcher()),
          synced: new Date().toISOString()
        };

        await store.set(key, data);

        return data;
      })().finally(() => inflight.delete(key))
    );
  }

  return inflight.get(key);
}

const RETRY_MS = 5 * 60 * 1000;
const lastRetry = new Map();

/**
 * Cached copy if fresh. An expired copy is served at once, marked stale,
 * while a refresh runs in the background (at most one every RETRY_MS), so a
 * regulator outage never makes visitors wait.
 */
export async function load(store, key) {
  let data;

  try {
    data = await store.get(key);
  } catch (error) {
    console.warn(`Cache read failed for ${key}:`, error);
  }

  if (!data) {
    // shortcut: with nothing cached (first boot) every request waits on the
    // regulator; throttle this too if first-boot outages become a problem.
    try {
      return await refresh(store, key);
    } catch (error) {
      console.error(`Fresh fetch failed for ${key}:`, error);

      return { error: String(error), synced: null };
    }
  }

  if (Date.now() - new Date(data.synced) < REGISTRIES[key].ttl) {
    return data;
  }

  if (Date.now() - (lastRetry.get(key) ?? 0) > RETRY_MS) {
    lastRetry.set(key, Date.now());

    refresh(store, key).catch((error) =>
      console.error(`Background refresh failed for ${key}:`, error)
    );
  }

  return { ...data, stale: true };
}

function get(url, accept) {
  return fetch(url, {
    headers: {
      "User-Agent": UA,
      ...(accept && { Accept: accept })
    },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  });
}

/**
 * Bank of Canada — one request returns registered and in_review.
 */
async function fetchBoc() {
  const response = await get(SRC.boc, "application/json");

  if (!response.ok) {
    throw new Error(`BoC ${response.status}`);
  }

  const json = await response.json();

  const pick = (accounts) =>
    (accounts || []).map((entry) => ({
      id: entry.id,
      en_legal_name: entry.en_legal_name,
      fr_legal_name: entry.fr_legal_name,
      main_trade_name: entry.main_trade_name,
      head_office_country: entry.head_office_country,
      has_violations: entry.has_violations,
      status: entry.status,
      created_on: entry.created_on
    }));

  const registered = pick(json?.accounts?.registered);

  // An empty list means the feed changed or broke; keep the cached copy.
  if (!registered.length) {
    throw new Error("BoC returned no registered accounts");
  }

  return {
    data: {
      accounts: {
        registered,
        in_review: pick(json?.accounts?.in_review)
      }
    }
  };
}

/**
 * FINTRAC — prefer JSON; if it fails or is empty, fall back to CSV.
 */
async function fetchFintrac() {
  try {
    const response = await get(SRC.fintracJson, "application/json");

    if (response.ok) {
      const json = await response.json();

      const rows = Array.isArray(json)
        ? json
        : json.data || json.aaData;

      if (rows?.length) {
        return { rows };
      }
    }
  } catch (error) {
    console.warn("FINTRAC JSON failed, using CSV:", error);
  }

  const response = await get(SRC.fintracCsv);

  if (!response.ok) {
    throw new Error(`FINTRAC ${response.status}`);
  }

  const rows = parseCsv(await response.text());

  // An empty list means the feed changed or broke; keep the cached copy.
  if (!rows.length) {
    throw new Error("FINTRAC returned no rows");
  }

  return { rows };
}

/**
 * CSV parser
 *
 * Handles:
 * - quoted fields
 * - commas inside quotes
 * - escaped quotes
 * - Windows CRLF
 * - UTF-8 BOM
 */
export function parseCsv(text) {
  const rows = [];

  let row = [];
  let cell = "";
  let quoted = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];

    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        cell += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      row.push(cell);
      cell = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[i + 1] === "\n") {
        i++;
      }

      row.push(cell);
      rows.push(row);

      row = [];
      cell = "";
    } else {
      cell += char;
    }
  }

  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }

  if (!rows.length) {
    return [];
  }

  const head = rows
    .shift()
    .map((header) =>
      header.replace(/^﻿/, "").trim()
    );

  return rows
    .filter(
      (r) =>
        r.length === head.length &&
        r.some(Boolean)
    )
    .map((r) =>
      Object.fromEntries(
        head.map((header, index) => [
          header,
          r[index]
        ])
      )
    );
}
