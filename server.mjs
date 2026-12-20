/**
 * ComplyFactor Registries API
 *
 * GET /registries
 *
 * Pulls:
 * - Bank of Canada PSP registry
 * - FINTRAC MSB registry
 *
 * Both are refreshed daily and cached on disk (DATA_DIR). If a regulator is
 * unreachable, the last copy is served marked stale.
 *
 * Environment: PORT (3000), HOST (127.0.0.1), DATA_DIR (./data),
 * REGISTRY_USER_AGENT.
 */

import { createServer } from "node:http";

import { DAY_MS, KEYS, fileStore, load, refresh } from "./lib/registries.mjs";

const ALLOW = [
  "https://complyfactor.com",
  "https://www.complyfactor.com",
  "https://complyfactor.webflow.io"
];

const store = fileStore(process.env.DATA_DIR || "./data");

const JSON_TYPE = { "Content-Type": "application/json; charset=utf-8" };

const server = createServer(async (req, res) => {
  const send = (status, headers, body) => {
    res.writeHead(status, headers);
    res.end(body);
  };

  // Plain string compare: URL parsing throws on paths like "//".
  if (req.url.split("?")[0] !== "/registries") {
    return send(404, {}, "Not found");
  }

  const origin = req.headers.origin || "";

  const cors = {
    "Access-Control-Allow-Origin": ALLOW.includes(origin)
      ? origin
      : ALLOW[0],
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin"
  };

  // Handle CORS preflight
  if (req.method === "OPTIONS") {
    return send(204, cors);
  }

  // Only GET is allowed
  if (req.method !== "GET") {
    return send(405, cors, "Method not allowed");
  }

  try {
    const [boc, fintrac] = await Promise.all([
      load(store, "boc"),
      load(store, "fintrac")
    ]);

    const degraded = [boc, fintrac].some((d) => d.error || d.stale);

    const body = JSON.stringify({
      // Age of the oldest dataset; null if either one is missing.
      synced:
        boc.synced && fintrac.synced
          ? [boc.synced, fintrac.synced].sort()[0]
          : null,
      boc,
      fintrac
    });

    send(
      200,
      {
        ...cors,
        ...JSON_TYPE,

        // Browser/CDN cache for 1 hour; errors and stale data must not stick.
        "Cache-Control": degraded ? "no-store" : "public, max-age=3600"
      },
      body
    );
  } catch (error) {
    console.error("Registry API error:", error);

    send(
      500,
      { ...cors, ...JSON_TYPE },
      JSON.stringify({
        error: "Unable to load registry data",
        synced: null
      })
    );
  }
});

// Warm the cache at startup (fetches only what is missing or expired).
KEYS.forEach((key) => load(store, key));

// Daily refresh. Each registry is independent: one regulator being down
// does not block the other.
setInterval(() => {
  KEYS.forEach((key) =>
    refresh(store, key).catch((error) =>
      console.error(`Daily refresh failed for ${key}:`, error)
    )
  );
}, DAY_MS);

const port = Number(process.env.PORT) || 3000;
const host = process.env.HOST || "127.0.0.1";

server.listen(port, host, () => {
  console.log(`Registries API listening on http://${host}:${port}/registries`);
});
