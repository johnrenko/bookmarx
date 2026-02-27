#!/usr/bin/env node

import http from "node:http";
import process from "node:process";
import { runBookmarkPlanner } from "./bookmark-planner.mjs";

function toInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const HOST = process.env.HOST || "0.0.0.0";
const PORT = toInt(process.env.PORT, 8787);
const PLAN_API_KEY = process.env.PLAN_API_KEY || "";
const CORS_ORIGIN = process.env.CORS_ORIGIN || "*";

let activeRunPromise = null;
let activeRunStartedAt = null;

function sendJson(response, statusCode, payload) {
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": CORS_ORIGIN,
  });
  response.end(`${JSON.stringify(payload)}\n`);
}

function isAuthorized(request) {
  if (!PLAN_API_KEY) return true;

  const headerApiKey = request.headers["x-api-key"];
  if (headerApiKey && headerApiKey === PLAN_API_KEY) return true;

  const authHeader = request.headers.authorization || "";
  if (authHeader.startsWith("Bearer ") && authHeader.slice(7) === PLAN_API_KEY) {
    return true;
  }

  return false;
}

async function readBody(request, maxBytes = 1_000_000) {
  const chunks = [];
  let total = 0;

  for await (const chunk of request) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error("Request body too large.");
    }
    chunks.push(chunk);
  }

  return Buffer.concat(chunks).toString("utf8");
}

async function parseJsonBody(request) {
  const rawBody = await readBody(request);
  if (!rawBody.trim()) return {};

  try {
    const parsed = JSON.parse(rawBody);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    throw new Error("Body must be valid JSON.");
  }
}

function pickValue(source, ...keys) {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(source, key)) {
      return source[key];
    }
  }
  return undefined;
}

function plannerOptionsFromBody(body) {
  const options = {
    sort: pickValue(body, "sort", "sortMode"),
    sessionMinutes: pickValue(body, "sessionMinutes"),
    maxNewBookmarks: pickValue(body, "maxNewBookmarks", "max"),
    rememberCount: pickValue(body, "rememberCount"),
    outputDir: pickValue(body, "outputDir"),
    statePath: pickValue(body, "statePath"),
    dryRun: pickValue(body, "dryRun"),
    userId: pickValue(body, "userId", "xUserId"),
  };

  return Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined));
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);

  if (request.method === "OPTIONS") {
    response.writeHead(204, {
      "Access-Control-Allow-Origin": CORS_ORIGIN,
      "Access-Control-Allow-Headers": "Content-Type, x-api-key, Authorization",
      "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
      "Access-Control-Max-Age": "86400",
    });
    response.end();
    return;
  }

  if (request.method === "GET" && url.pathname === "/health") {
    return sendJson(response, 200, {
      ok: true,
      running: Boolean(activeRunPromise),
      startedAt: activeRunStartedAt,
    });
  }

  if (request.method === "POST" && url.pathname === "/api/plan-bookmarks") {
    if (!isAuthorized(request)) {
      return sendJson(response, 401, {
        ok: false,
        error: "Unauthorized. Provide PLAN_API_KEY via x-api-key or Authorization: Bearer.",
      });
    }

    if (activeRunPromise) {
      return sendJson(response, 409, {
        ok: false,
        error: "A planner run is already in progress.",
        startedAt: activeRunStartedAt,
      });
    }

    let body;
    try {
      body = await parseJsonBody(request);
    } catch (error) {
      return sendJson(response, 400, {
        ok: false,
        error: error.message,
      });
    }

    const options = plannerOptionsFromBody(body);

    try {
      activeRunStartedAt = new Date().toISOString();
      activeRunPromise = runBookmarkPlanner(options);
      const result = await activeRunPromise;

      return sendJson(response, 200, {
        ok: true,
        result,
      });
    } catch (error) {
      return sendJson(response, 500, {
        ok: false,
        error: error.message,
      });
    } finally {
      activeRunPromise = null;
      activeRunStartedAt = null;
    }
  }

  return sendJson(response, 404, {
    ok: false,
    error: "Not found.",
  });
});

server.listen(PORT, HOST, () => {
  console.log(`Bookmark planner API listening on http://${HOST}:${PORT}`);
  console.log("POST /api/plan-bookmarks");
  console.log("GET  /health");
  console.log(`CORS origin: ${CORS_ORIGIN}`);
  if (!PLAN_API_KEY) {
    console.log("Warning: PLAN_API_KEY is not set. Endpoint is currently open.");
  }
});
