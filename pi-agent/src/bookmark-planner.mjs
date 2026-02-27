#!/usr/bin/env node

import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const DEFAULTS = {
  apiBaseUrl: "https://api.x.com/2",
  sortMode: "balanced",
  sessionMinutes: 30,
  maxResultsPerPage: 100,
  maxNewBookmarks: 300,
  rememberCount: 30,
  statePath: ".data/bookmark-planner-state.json",
  outputDir: "plans",
};

const TYPE_PRIORITY = {
  article: 1,
  thread: 2,
  video: 3,
  image: 4,
  gif: 5,
  quote: 6,
  text: 7,
  retweet: 8,
};

function toCamelCase(value) {
  return value.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}

function parseArgs(argv) {
  const options = {};

  for (const arg of argv) {
    if (!arg.startsWith("--")) continue;
    const clean = arg.slice(2);

    if (clean.includes("=")) {
      const [rawKey, ...rest] = clean.split("=");
      options[toCamelCase(rawKey)] = rest.join("=");
    } else {
      options[toCamelCase(clean)] = true;
    }
  }

  return options;
}

function toInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function toBoolean(value, fallback = false) {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value > 0;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "1" || normalized === "true" || normalized === "yes") return true;
    if (normalized === "0" || normalized === "false" || normalized === "no") return false;
  }

  return fallback;
}

function normalizeSortMode(value) {
  const mode = String(value || "").toLowerCase();
  const allowed = new Set(["balanced", "importance", "length", "type"]);
  return allowed.has(mode) ? mode : DEFAULTS.sortMode;
}

function loadConfig(options = {}, env = process.env) {
  const accessToken =
    options.accessToken || options.xAccessToken || env.X_ACCESS_TOKEN || env.X_BEARER_TOKEN || "";

  if (!accessToken) {
    throw new Error("Missing X access token. Set X_ACCESS_TOKEN in your environment.");
  }

  return {
    apiBaseUrl: options.apiBaseUrl || env.X_API_BASE_URL || DEFAULTS.apiBaseUrl,
    accessToken,
    userId: options.userId || env.X_USER_ID || "",
    sortMode: normalizeSortMode(
      options.sortMode || options.sort || env.SORT_MODE || DEFAULTS.sortMode,
    ),
    sessionMinutes: toInt(options.sessionMinutes ?? env.SESSION_MINUTES, DEFAULTS.sessionMinutes),
    maxResultsPerPage: Math.min(
      100,
      toInt(options.pageSize ?? options.maxResultsPerPage ?? env.PAGE_SIZE, DEFAULTS.maxResultsPerPage),
    ),
    maxNewBookmarks: toInt(
      options.maxNewBookmarks ?? options.max ?? env.MAX_NEW_BOOKMARKS,
      DEFAULTS.maxNewBookmarks,
    ),
    rememberCount: toInt(options.rememberCount ?? env.REMEMBER_COUNT, DEFAULTS.rememberCount),
    statePath: options.statePath || env.STATE_PATH || DEFAULTS.statePath,
    outputDir: options.outputDir || env.OUTPUT_DIR || DEFAULTS.outputDir,
    dryRun: toBoolean(options.dryRun, env.DRY_RUN === "1"),
  };
}

async function loadState(statePath) {
  try {
    const content = await fs.readFile(statePath, "utf8");
    const parsed = JSON.parse(content);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (error) {
    if (error && error.code === "ENOENT") return {};
    throw error;
  }
}

async function saveState(statePath, state) {
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  await fs.writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryDelayMs(response, attempt) {
  if (response.status === 429) {
    const resetHeader = response.headers.get("x-rate-limit-reset");
    if (resetHeader) {
      const resetSeconds = Number.parseInt(resetHeader, 10);
      if (Number.isFinite(resetSeconds)) {
        const wait = Math.max(resetSeconds * 1000 - Date.now(), 1500);
        return wait;
      }
    }
  }

  return 1000 * (attempt + 1);
}

async function fetchJson(url, token, attempt = 0) {
  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
  });

  if (response.ok) {
    return response.json();
  }

  const body = await response.text();

  if ((response.status === 429 || response.status >= 500) && attempt < 3) {
    const wait = retryDelayMs(response, attempt);
    await sleep(wait);
    return fetchJson(url, token, attempt + 1);
  }

  throw new Error(
    `X API request failed (${response.status} ${response.statusText}): ${body.slice(0, 500)}`,
  );
}

async function resolveUserId(config) {
  if (config.userId) return config.userId;

  const meUrl = new URL(`${config.apiBaseUrl}/users/me`);
  meUrl.searchParams.set("user.fields", "id,username");

  const payload = await fetchJson(meUrl, config.accessToken);
  const id = payload?.data?.id;

  if (!id) {
    throw new Error(
      "Unable to resolve user id from /users/me. Set X_USER_ID manually or ensure your token has users.read scope.",
    );
  }

  return id;
}

function buildBookmarksUrl(config, userId, nextToken) {
  const url = new URL(`${config.apiBaseUrl}/users/${userId}/bookmarks`);
  url.searchParams.set("max_results", String(config.maxResultsPerPage));
  url.searchParams.set(
    "tweet.fields",
    [
      "created_at",
      "lang",
      "public_metrics",
      "entities",
      "attachments",
      "referenced_tweets",
      "note_tweet",
      "text",
    ].join(","),
  );
  url.searchParams.set("expansions", "author_id,attachments.media_keys");
  url.searchParams.set("user.fields", "id,name,username,verified,public_metrics");
  url.searchParams.set("media.fields", "type,duration_ms,url,preview_image_url");

  if (nextToken) {
    url.searchParams.set("pagination_token", nextToken);
  }

  return url;
}

async function fetchNewBookmarks(config, userId, knownBookmarkIds) {
  const knownSet = new Set(Array.isArray(knownBookmarkIds) ? knownBookmarkIds : []);
  const tweets = [];
  const users = new Map();
  const media = new Map();

  let nextToken;
  let stop = false;

  while (!stop) {
    const url = buildBookmarksUrl(config, userId, nextToken);
    const payload = await fetchJson(url, config.accessToken);

    const pageTweets = payload?.data || [];
    const pageUsers = payload?.includes?.users || [];
    const pageMedia = payload?.includes?.media || [];

    for (const user of pageUsers) users.set(user.id, user);
    for (const mediaItem of pageMedia) media.set(mediaItem.media_key, mediaItem);

    if (pageTweets.length === 0) break;

    for (const tweet of pageTweets) {
      if (knownSet.has(tweet.id)) {
        stop = true;
        break;
      }

      tweets.push(tweet);

      if (tweets.length >= config.maxNewBookmarks) {
        stop = true;
        break;
      }
    }

    if (stop) break;

    nextToken = payload?.meta?.next_token;
    if (!nextToken) break;
  }

  return { tweets, users, media };
}

function isXDomain(hostname) {
  const host = String(hostname || "").toLowerCase();
  return (
    host === "x.com" ||
    host.endsWith(".x.com") ||
    host === "twitter.com" ||
    host.endsWith(".twitter.com") ||
    host === "t.co"
  );
}

function extractLinks(tweet) {
  const urls = tweet?.entities?.urls || [];

  return urls
    .map((entry) => entry?.expanded_url || entry?.unwound_url || entry?.url)
    .filter(Boolean)
    .map((rawUrl) => {
      try {
        const parsed = new URL(rawUrl);
        return {
          rawUrl,
          hostname: parsed.hostname.toLowerCase(),
          pathname: parsed.pathname,
          isExternal: !isXDomain(parsed.hostname.toLowerCase()),
        };
      } catch {
        return {
          rawUrl,
          hostname: "",
          pathname: "",
          isExternal: false,
        };
      }
    });
}

function extractText(tweet) {
  return String(tweet?.note_tweet?.text || tweet?.text || "")
    .replace(/\s+/g, " ")
    .trim();
}

function classifyContentType(tweet, text, mediaItems, links) {
  const externalLinkCount = links.filter((link) => link.isExternal).length;

  if (externalLinkCount > 0) return "article";
  if (/(^|\s)\d+\/\d+\b|🧵|\bthread\b/i.test(text)) return "thread";
  if (mediaItems.some((item) => item.type === "video")) return "video";
  if (mediaItems.some((item) => item.type === "photo")) return "image";
  if (mediaItems.some((item) => item.type === "animated_gif")) return "gif";

  const referenceTypes = new Set((tweet?.referenced_tweets || []).map((item) => item.type));
  if (referenceTypes.has("quoted")) return "quote";
  if (referenceTypes.has("retweeted")) return "retweet";

  return "text";
}

function estimateReadingMinutes(text, type, links, mediaItems) {
  let minutes = Math.max(0.5, text.length / 950);

  if (type === "article") minutes += 8;
  if (type === "thread") minutes += 4;
  if (type === "video") minutes += 3;
  if (type === "image") minutes += 1;
  if (type === "gif") minutes += 1.5;
  if (type === "quote") minutes += 0.5;

  const extraExternalLinks = Math.max(
    0,
    links.filter((link) => link.isExternal).length - (type === "article" ? 1 : 0),
  );

  minutes += extraExternalLinks * 2;
  minutes += Math.max(0, mediaItems.length - 1) * 0.5;

  return Math.round(minutes * 10) / 10;
}

function scoreImportance(tweet, author, type, links) {
  const metrics = tweet?.public_metrics || {};

  const engagement =
    Math.log1p(metrics.like_count || 0) * 12 +
    Math.log1p(metrics.retweet_count || 0) * 14 +
    Math.log1p(metrics.reply_count || 0) * 10 +
    Math.log1p(metrics.quote_count || 0) * 10;

  const followers = author?.public_metrics?.followers_count || 0;
  const authorBoost = Math.min(12, Math.log10(followers + 1) * 3) + (author?.verified ? 6 : 0);

  const typeBoostByKind = {
    article: 7,
    thread: 6,
    video: 5,
    image: 3,
    gif: 2,
    quote: 2,
    text: 1,
    retweet: 0,
  };

  const externalLinks = links.filter((link) => link.isExternal).length;
  const linkBoost = Math.min(4, externalLinks * 2);

  const rawScore = engagement + authorBoost + (typeBoostByKind[type] || 0) + linkBoost;
  const score = Math.round(rawScore);

  return Math.max(1, Math.min(100, score));
}

function readingLengthBucket(readingMinutes) {
  if (readingMinutes <= 2) return "short";
  if (readingMinutes <= 6) return "medium";
  return "long";
}

function priorityTier(importance) {
  if (importance >= 75) return "high";
  if (importance >= 45) return "medium";
  return "low";
}

function truncateText(value, maxLength = 120) {
  const text = String(value || "").trim();
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength - 1)}…`;
}

function toPlanItem(tweet, usersById, mediaByKey) {
  const author = usersById.get(tweet.author_id) || null;
  const mediaItems = (tweet?.attachments?.media_keys || [])
    .map((key) => mediaByKey.get(key))
    .filter(Boolean);

  const links = extractLinks(tweet);
  const text = extractText(tweet);
  const type = classifyContentType(tweet, text, mediaItems, links);
  const readingMinutes = estimateReadingMinutes(text, type, links, mediaItems);
  const importance = scoreImportance(tweet, author, type, links);

  const username = author?.username || "i/web";

  return {
    id: tweet.id,
    url: `https://x.com/${username}/status/${tweet.id}`,
    createdAt: tweet.created_at || null,
    author: {
      id: author?.id || null,
      name: author?.name || "Unknown",
      username,
      verified: Boolean(author?.verified),
      followers: author?.public_metrics?.followers_count || 0,
    },
    type,
    importance,
    priority: priorityTier(importance),
    readingMinutes,
    length: readingLengthBucket(readingMinutes),
    externalLinkCount: links.filter((link) => link.isExternal).length,
    mediaCount: mediaItems.length,
    snippet: truncateText(text),
    metrics: {
      likes: tweet?.public_metrics?.like_count || 0,
      retweets: tweet?.public_metrics?.retweet_count || 0,
      replies: tweet?.public_metrics?.reply_count || 0,
      quotes: tweet?.public_metrics?.quote_count || 0,
    },
  };
}

function byTypePriority(a, b) {
  return (TYPE_PRIORITY[a.type] || 99) - (TYPE_PRIORITY[b.type] || 99);
}

function sortItems(items, mode) {
  const sorted = [...items];

  sorted.sort((a, b) => {
    if (mode === "importance") {
      return b.importance - a.importance || a.readingMinutes - b.readingMinutes || byTypePriority(a, b);
    }

    if (mode === "length") {
      return a.readingMinutes - b.readingMinutes || b.importance - a.importance || byTypePriority(a, b);
    }

    if (mode === "type") {
      return byTypePriority(a, b) || b.importance - a.importance || a.readingMinutes - b.readingMinutes;
    }

    const scoreA = a.importance - a.readingMinutes * 2 + (9 - (TYPE_PRIORITY[a.type] || 9));
    const scoreB = b.importance - b.readingMinutes * 2 + (9 - (TYPE_PRIORITY[b.type] || 9));

    return scoreB - scoreA || b.importance - a.importance || a.readingMinutes - b.readingMinutes;
  });

  return sorted;
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function buildSessions(sortedItems, sessionMinutes) {
  const sessions = [];
  let current = {
    index: 1,
    totalMinutes: 0,
    items: [],
  };

  for (const item of sortedItems) {
    const exceedsTarget =
      current.items.length > 0 && current.totalMinutes + item.readingMinutes > sessionMinutes;

    if (exceedsTarget) {
      current.totalMinutes = round1(current.totalMinutes);
      sessions.push(current);
      current = {
        index: sessions.length + 1,
        totalMinutes: 0,
        items: [],
      };
    }

    current.items.push(item);
    current.totalMinutes += item.readingMinutes;
  }

  if (current.items.length > 0) {
    current.totalMinutes = round1(current.totalMinutes);
    sessions.push(current);
  }

  return sessions;
}

function mergeKnownIds(newIds, previousIds, rememberCount) {
  const merged = [];
  const seen = new Set();

  for (const id of [...newIds, ...previousIds]) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    merged.push(id);
    if (merged.length >= rememberCount) break;
  }

  return merged;
}

function summarizeItem(item, index) {
  return `${index + 1}. [${item.importance}/100 • ${item.readingMinutes}m • ${item.type}] @${item.author.username} — ${item.snippet} (${item.url})`;
}

function buildMarkdownPlan({
  generatedAt,
  userId,
  items,
  sorted,
  sessions,
  byImportance,
  byLength,
  byType,
  sortMode,
  sessionMinutes,
}) {
  const totalMinutes = round1(items.reduce((sum, item) => sum + item.readingMinutes, 0));
  const lines = [];

  lines.push("# Bookmark Reading Plan");
  lines.push("");
  lines.push(`- Generated at: ${generatedAt}`);
  lines.push(`- User ID: ${userId}`);
  lines.push(`- New bookmarks scanned: ${items.length}`);
  lines.push(`- Estimated reading time: ${totalMinutes} minutes`);
  lines.push(`- Sort mode: ${sortMode}`);
  lines.push(`- Session target: ${sessionMinutes} minutes`);
  lines.push("");

  lines.push("## Suggested reading sessions");
  lines.push("");

  for (const session of sessions) {
    lines.push(
      `### Session ${session.index} (~${session.totalMinutes} min, ${session.items.length} bookmark${
        session.items.length > 1 ? "s" : ""
      })`,
    );

    session.items.forEach((item, index) => {
      lines.push(summarizeItem(item, index));
    });

    lines.push("");
  }

  lines.push("## Alternative orders");
  lines.push("");

  lines.push("### Highest importance first");
  byImportance.slice(0, 20).forEach((item, index) => lines.push(summarizeItem(item, index)));
  lines.push("");

  lines.push("### Quickest reads first");
  byLength.slice(0, 20).forEach((item, index) => lines.push(summarizeItem(item, index)));
  lines.push("");

  lines.push("### Grouped by type");
  const groupedByType = new Map();
  for (const item of byType) {
    if (!groupedByType.has(item.type)) groupedByType.set(item.type, []);
    groupedByType.get(item.type).push(item);
  }

  for (const [type, typeItems] of groupedByType.entries()) {
    lines.push(`#### ${type} (${typeItems.length})`);
    typeItems.forEach((item, index) => lines.push(summarizeItem(item, index)));
    lines.push("");
  }

  lines.push("## Full queue");
  sorted.forEach((item, index) => lines.push(summarizeItem(item, index)));
  lines.push("");

  return `${lines.join("\n")}\n`;
}

async function writePlanFiles(outputDir, markdownContent, jsonContent) {
  await fs.mkdir(outputDir, { recursive: true });

  const timestamp = new Date().toISOString().replace(/[:]/g, "-");
  const markdownPath = path.resolve(outputDir, `bookmark-plan-${timestamp}.md`);
  const jsonPath = path.resolve(outputDir, `bookmark-plan-${timestamp}.json`);

  await fs.writeFile(markdownPath, markdownContent, "utf8");
  await fs.writeFile(jsonPath, `${JSON.stringify(jsonContent, null, 2)}\n`, "utf8");

  return { markdownPath, jsonPath };
}

export async function runBookmarkPlanner(options = {}) {
  const env = options.env || process.env;
  const config = loadConfig(options, env);
  const state = await loadState(config.statePath);
  const knownBookmarkIds = Array.isArray(state.knownBookmarkIds) ? state.knownBookmarkIds : [];

  const userId = await resolveUserId(config);
  const { tweets, users, media } = await fetchNewBookmarks(config, userId, knownBookmarkIds);

  const generatedAt = new Date().toISOString();

  if (tweets.length === 0) {
    if (!config.dryRun) {
      await saveState(config.statePath, {
        ...state,
        userId,
        lastRunAt: generatedAt,
        knownBookmarkIds,
      });
    }

    return {
      generatedAt,
      userId,
      sortMode: config.sortMode,
      sessionMinutes: config.sessionMinutes,
      newBookmarks: 0,
      totalMinutes: 0,
      sessions: 0,
      output: null,
      dryRun: config.dryRun,
      message: "No new bookmarks found since your last run.",
    };
  }

  const items = tweets.map((tweet) => toPlanItem(tweet, users, media));
  const sorted = sortItems(items, config.sortMode);
  const byImportance = sortItems(items, "importance");
  const byLength = sortItems(items, "length");
  const byType = sortItems(items, "type");
  const sessions = buildSessions(sorted, config.sessionMinutes);

  const totalMinutes = round1(items.reduce((sum, item) => sum + item.readingMinutes, 0));

  const markdown = buildMarkdownPlan({
    generatedAt,
    userId,
    items,
    sorted,
    sessions,
    byImportance,
    byLength,
    byType,
    sortMode: config.sortMode,
    sessionMinutes: config.sessionMinutes,
  });

  const planJson = {
    generatedAt,
    userId,
    sortMode: config.sortMode,
    sessionMinutes: config.sessionMinutes,
    newBookmarks: items.length,
    totalMinutes,
    sessions,
    orders: {
      chosen: sorted,
      importance: byImportance,
      length: byLength,
      type: byType,
    },
  };

  const output = await writePlanFiles(config.outputDir, markdown, planJson);

  if (!config.dryRun) {
    const newKnownBookmarkIds = mergeKnownIds(
      tweets.map((tweet) => tweet.id),
      knownBookmarkIds,
      config.rememberCount,
    );

    await saveState(config.statePath, {
      lastRunAt: generatedAt,
      userId,
      knownBookmarkIds: newKnownBookmarkIds,
      lastPlan: {
        markdownPath: output.markdownPath,
        jsonPath: output.jsonPath,
        newBookmarks: items.length,
        totalMinutes,
      },
    });
  }

  return {
    generatedAt,
    userId,
    sortMode: config.sortMode,
    sessionMinutes: config.sessionMinutes,
    newBookmarks: items.length,
    totalMinutes,
    sessions: sessions.length,
    output,
    dryRun: config.dryRun,
    message: `Scanned ${items.length} new bookmark(s).`,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const result = await runBookmarkPlanner(args);

  console.log(result.message);
  if (result.output?.markdownPath) {
    console.log(`Plan (markdown): ${result.output.markdownPath}`);
  }
  if (result.output?.jsonPath) {
    console.log(`Plan (json): ${result.output.jsonPath}`);
  }
  if (result.dryRun) {
    console.log("Dry run enabled: state file was not updated.");
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isMainModule()) {
  main().catch((error) => {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  });
}
