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

function decodeEntities(value: string): string {
  const named: Record<string, string> = {
    amp: "&",
    quot: '"',
    apos: "'",
    lt: "<",
    gt: ">",
  };
  return value.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, entity: string) => {
    if (entity.startsWith("#")) {
      const code =
        entity[1]?.toLowerCase() === "x"
          ? parseInt(entity.slice(2), 16)
          : parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return named[entity.toLowerCase()] ?? match;
  });
}

function getAttribute(tag: string, attribute: string): string | null {
  const match = tag.match(
    new RegExp(`${attribute}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i"),
  );
  if (!match) return null;
  return decodeEntities(match[2] ?? match[3] ?? "");
}

function extractMetaTags(html: string): Map<string, string> {
  const tags = new Map<string, string>();
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const key = getAttribute(tag, "property") ?? getAttribute(tag, "name");
    const content = getAttribute(tag, "content");
    if (!key || content === null) continue;
    const normalized = key.trim().toLowerCase();
    if (!tags.has(normalized)) tags.set(normalized, content.trim());
  }
  return tags;
}

function getVideoType(tags: Map<string, string>): string | null {
  for (const key of VIDEO_TYPE_KEYS) {
    const value = tags.get(key);
    if (value) return value.toLowerCase();
  }
  return null;
}

function getVideoUrl(tags: Map<string, string>): string | null {
  const type = getVideoType(tags);
  if (type && !SUPPORTED_VIDEO_TYPES.includes(type)) return null;
  for (const key of VIDEO_META_KEYS) {
    const value = tags.get(key);
    if (value && /^https?:\/\//i.test(value)) return value;
  }
  return null;
}

function isReady(tags: Map<string, string>): boolean {
  const title = tags.get("og:title")?.toLowerCase() ?? "";
  if (title.includes(LOGIN_WALL_TITLE)) return false;
  return getVideoUrl(tags) !== null;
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
      const tags = extractMetaTags(html);
      if (isReady(tags)) {
        const rawVideoUrl = getVideoUrl(tags);
        return {
          ready: true,
          videoUrl: rawVideoUrl ? await pickVideoUrl(rawVideoUrl) : null,
        };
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
  const run = preflightQueue.then(
    () => runPreflight(facebedUrl),
    () => runPreflight(facebedUrl),
  );
  preflightQueue = run.then(
    () => undefined,
    () => undefined,
  );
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
