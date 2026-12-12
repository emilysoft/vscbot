import { load, type CheerioAPI } from "cheerio";

/*
 * Preflight de facebed.
 *
 * facebed no tiene cola ni estado: cada request vuelve a scrapear Facebook. Si
 * el scrape falla devuelve una página de fallback con `og:title` "Log in or
 * sign up to view" y sin video. Para no publicar un enlace que Discord no va a
 * poder embeber, se consulta antes con el mismo User-Agent de Discordbot y solo
 * se considera listo cuando la página trae un video utilizable.
 */

const DISCORD_BOT_USER_AGENT =
  "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)";

const PREFLIGHT_ATTEMPT_TIMEOUT = 10_000;
const PREFLIGHT_DEADLINE = 27_000;
const PREFLIGHT_RETRY_DELAY = 1_000;
const POSITIVE_CACHE_TTL = 5 * 60 * 1000;
const NEGATIVE_CACHE_TTL = 30 * 1000;
const MAX_CACHE_ENTRIES = 100;

const LOGIN_WALL_TITLE = "log in or sign up to view";

const VIDEO_META_KEYS = [
  "og:video",
  "og:video:secure_url",
  "og:video:url",
  "twitter:player:stream",
];

const VIDEO_TYPE_KEYS = ["og:video:type", "twitter:player:stream:content_type"];

const SUPPORTED_VIDEO_TYPES = ["video/mp4", "video/webm", "video/quicktime"];

export interface FacebedVideo {
  ready: boolean;
  videoUrl: string | null;
}

const preflightCache = new Map<
  string,
  { video: FacebedVideo; timestamp: number }
>();

let preflightQueue: Promise<unknown> = Promise.resolve();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readMeta($: CheerioAPI, key: string): string | null {
  const value = $(`meta[property="${key}"], meta[name="${key}"]`)
    .first()
    .attr("content");
  return value?.trim() || null;
}

function parseVideoUrl(html: string): string | null {
  const $ = load(html);
  const title = readMeta($, "og:title") ?? "";
  if (title.toLowerCase().includes(LOGIN_WALL_TITLE)) return null;

  const type = VIDEO_TYPE_KEYS.map((key) =>
    readMeta($, key)?.toLowerCase(),
  ).find(Boolean);
  if (type && !SUPPORTED_VIDEO_TYPES.includes(type)) return null;

  for (const key of VIDEO_META_KEYS) {
    const value = readMeta($, key);
    if (value && /^https?:\/\//i.test(value)) return value;
  }
  return null;
}

// facebed scrapea desde Vietnam, así que su og:video suele apuntar a un edge
// regional (video.fhanXX.fna.fbcdn.net). Ese host responde, pero el navegador
// acaba siempre en el host global y Discord necesita medir el archivo dentro de
// 10 s, así que se prefiere video.xx.fbcdn.net cuando responde.
const CANONICAL_VIDEO_HOST = "video.xx.fbcdn.net";
const VIDEO_HOST_PROBE_TIMEOUT = 5000;

function normalizeVideoHost(videoUrl: string): string {
  try {
    const parsed = new URL(videoUrl);
    const hostname = parsed.hostname.toLowerCase();
    if (!/^video\.[a-z0-9.-]+\.fbcdn\.net$/.test(hostname)) return videoUrl;
    if (hostname === CANONICAL_VIDEO_HOST) return videoUrl;
    parsed.hostname = CANONICAL_VIDEO_HOST;
    return parsed.toString();
  } catch {
    return videoUrl;
  }
}

async function isReachable(videoUrl: string): Promise<boolean> {
  const response = await fetch(videoUrl, {
    headers: {
      "User-Agent": DISCORD_BOT_USER_AGENT,
      Range: "bytes=0-1",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(VIDEO_HOST_PROBE_TIMEOUT),
  }).catch(() => null);
  if (!response) return false;
  await response.body?.cancel().catch(() => undefined);
  return response.ok || response.status === 206;
}

async function pickVideoUrl(videoUrl: string): Promise<string> {
  const normalized = normalizeVideoHost(videoUrl);
  if (normalized === videoUrl) return videoUrl;
  return (await isReachable(normalized)) ? normalized : videoUrl;
}

async function fetchFacebedHtml(url: string): Promise<string | null> {
  const response = await fetch(url, {
    headers: {
      "User-Agent": DISCORD_BOT_USER_AGENT,
      Accept: "text/html,application/xhtml+xml",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(PREFLIGHT_ATTEMPT_TIMEOUT),
  }).catch(() => null);
  if (!response || !response.ok) return null;
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("html")) return null;
  return response.text().catch(() => null);
}

async function runPreflight(facebedUrl: string): Promise<FacebedVideo> {
  const deadline = Date.now() + PREFLIGHT_DEADLINE;
  while (Date.now() < deadline) {
    const html = await fetchFacebedHtml(facebedUrl);
    if (html) {
      const videoUrl = parseVideoUrl(html);
      if (videoUrl) {
        return { ready: true, videoUrl: await pickVideoUrl(videoUrl) };
      }
    }
    if (Date.now() + PREFLIGHT_RETRY_DELAY >= deadline) break;
    await sleep(PREFLIGHT_RETRY_DELAY);
  }
  return { ready: false, videoUrl: null };
}

// Un solo preflight a la vez para no martillear facebed cuando llegan varios
// enlaces de Facebook a la vez.
function enqueuePreflight(facebedUrl: string): Promise<FacebedVideo> {
  const run = preflightQueue.then(() => runPreflight(facebedUrl));
  preflightQueue = run.catch(() => undefined);
  return run;
}

function cacheKey(facebedUrl: string): string {
  try {
    const parsed = new URL(facebedUrl);
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return facebedUrl;
  }
}

function pruneCache(): void {
  if (preflightCache.size <= MAX_CACHE_ENTRIES) return;
  const now = Date.now();
  for (const [key, entry] of preflightCache) {
    const ttl = entry.video.ready ? POSITIVE_CACHE_TTL : NEGATIVE_CACHE_TTL;
    if (now - entry.timestamp >= ttl) preflightCache.delete(key);
  }
  while (preflightCache.size > MAX_CACHE_ENTRIES) {
    const oldest = preflightCache.keys().next().value;
    if (oldest === undefined) return;
    preflightCache.delete(oldest);
  }
}

/**
 * Devuelve si facebed ya tiene un video embebible para ese enlace y, si lo
 * tiene, la URL directa del archivo (og:video) para usarla como fallback.
 */
export async function getFacebedVideo(
  facebedUrl: string,
): Promise<FacebedVideo> {
  const key = cacheKey(facebedUrl);
  const cached = preflightCache.get(key);
  if (cached) {
    const ttl = cached.video.ready ? POSITIVE_CACHE_TTL : NEGATIVE_CACHE_TTL;
    if (Date.now() - cached.timestamp < ttl) return cached.video;
    preflightCache.delete(key);
  }

  const video = await enqueuePreflight(facebedUrl);
  preflightCache.set(key, { video, timestamp: Date.now() });
  pruneCache();
  return video;
}
