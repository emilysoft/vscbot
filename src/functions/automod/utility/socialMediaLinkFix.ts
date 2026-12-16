import { Message, TextChannel } from "discord.js";
import Client from "../../../interfaces/ICustomClient.js";
import Iautomod from "../../../interfaces/Iautomod.js";
import { getFacebedVideo } from "../../lib/facebed.js";

const SOCIAL_MEDIA_PATTERNS = [
  {
    name: "twitter",
    domains: ["x.com", "twitter.com"],
    replacement: "fixupx.com",
    regex:
      /https?:\/\/(?:www\.)?\b(x|twitter)\b\.com\/[a-zA-Z0-9_]+\/status\/[0-9]+/gim,
  },
  {
    name: "instagram",
    domains: ["instagram.com"],
    replacement: "oginstagram.com",
    regex:
      /https?:\/\/(?:www\.)?instagram\.com\/(?:[a-zA-Z0-9_.]+\/)?(?:p|reel|reels|tv|share)\/[a-zA-Z0-9_-]+/gim,
  },
  {
    name: "facebook",
    domains: ["facebook.com", "fb.watch"],
    replacement: "facebed.com",
    regex:
      /https?:\/\/(?:www\.)?(facebook\.com|fb\.watch)\/[a-zA-Z0-9_/]+\/?/gim,
  },
  {
    name: "tiktok",
    domains: ["tiktok.com"],
    replacement: "kktiktok.com",
    regex:
      /https?:\/\/(?:www\.|vm\.|m\.|vt\.)?tiktok\.com\/[a-zA-Z0-9@_./]+/gim,
  },
];

const REPLACEMENT_DOMAINS = [
  "fixupx.com",
  "oginstagram.com",
  "facebed.com",
  "kktiktok.com",
];

const EMBED_SUPPRESSION_DELAY = 1500;
const EMBED_SUPPRESSION_DELAYS = [1500, 5000, 10000, 20000, 35000];
const MAX_RETRIES = 3;
const RETRY_DELAY = 1000;

const FACEBOOK_HANDLER_DOMAIN = "facebed.com";
const FACEBOOK_LINK_ATTEMPTS = 2;
const FACEBOOK_EMBED_WAIT = 12000;
const FACEBOOK_FALLBACK_WAIT = 15000;
const FACEBOOK_EMBED_POLL = 2000;
const MAX_FACEBOOK_LINKS = 3;
const MAX_EMBED_URL_LENGTH = 2048;
const TEMPORARY_WARNING_DELAY = 3000;
const LOGIN_WALL_TITLE = "log in or sign up to view";

const messagesNeedingEmbedSuppression = new Set<string>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getLabel(url: string): string {
  if (url.includes("fixupx.com")) return "See on X";
  if (url.includes("oginstagram.com")) return "See on Instagram";
  if (url.includes(FACEBOOK_HANDLER_DOMAIN)) return "See on Facebook";
  if (url.includes("kktiktok.com")) return "See on TikTok";
  return ".";
}

function withCacheBust(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.searchParams.set("v", Date.now().toString());
    return parsed.toString();
  } catch {
    return `${url}${url.includes("?") ? "&" : "?"}v=${Date.now()}`;
  }
}

function hasVideoEmbed(message: Message): boolean {
  return message.embeds.some((embed) => {
    const title = embed.title?.toLowerCase() ?? "";
    if (title.includes(LOGIN_WALL_TITLE)) return false;
    // Solo vale si Discord pudo medir el archivo: cuando no puede, quita el
    // video y deja un preview de enlace normal aunque el tipo siga siendo video.
    return Boolean(embed.video?.url);
  });
}

async function safeDelete(message: Message | null): Promise<void> {
  if (!message) return;
  await message.delete().catch(() => undefined);
}

async function sendTemporaryWarning(
  message: Message,
  content: string,
): Promise<void> {
  const warning = await message
    .reply({ content, allowedMentions: { repliedUser: false } })
    .catch(() => null);
  if (!warning) return;
  setTimeout(() => {
    warning.delete().catch(() => undefined);
  }, TEMPORARY_WARNING_DELAY);
}

async function sendReplacing(
  previous: Message | null,
  message: Message,
  content: string,
): Promise<Message | null> {
  await safeDelete(previous);
  return message
    .reply({ content, allowedMentions: { repliedUser: false } })
    .catch(() => null);
}

async function waitForVideoEmbed(
  message: Message,
  timeout = FACEBOOK_EMBED_WAIT,
): Promise<boolean> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    await sleep(FACEBOOK_EMBED_POLL);
    const fresh = await message.fetch().catch(() => null);
    if (fresh && hasVideoEmbed(fresh)) return true;
  }
  return false;
}

async function processFacebookUrl(
  message: Message,
  facebedUrl: string,
): Promise<void> {
  const loading = await message
    .reply({
      content: "-# ⏳ Procesando video de Facebook…",
      allowedMentions: { repliedUser: false },
    })
    .catch(() => null);
  if (!loading) return;

  let previous: Message | null = loading;
  let delivered = false;
  try {
    const video = await getFacebedVideo(facebedUrl);
    if (video.ready) {
      for (let attempt = 0; attempt < FACEBOOK_LINK_ATTEMPTS; attempt++) {
        const sent = await sendReplacing(
          previous,
          message,
          `-# [${getLabel(facebedUrl)}](${withCacheBust(facebedUrl)})`,
        );
        previous = sent;
        if (sent && (await waitForVideoEmbed(sent))) {
          delivered = true;
          return;
        }
      }

      if (video.videoUrl && video.videoUrl.length <= MAX_EMBED_URL_LENGTH) {
        const sent = await sendReplacing(
          previous,
          message,
          `-# [Descargar video](${video.videoUrl})`,
        );
        previous = sent;
        if (sent && (await waitForVideoEmbed(sent, FACEBOOK_FALLBACK_WAIT))) {
          delivered = true;
          return;
        }
      }
    }
  } finally {
    if (!delivered) {
      await safeDelete(previous);
      await sendTemporaryWarning(
        message,
        "⚠️ No se pudo obtener el video de Facebook.",
      );
    }
  }
}

function extractUrlsOutsideCodeBlocks(content: string): string[] {
  const urls: string[] = [];
  const codeBlockRegex = /```[\s\S]*?```|`[^`]+`/g;
  const cleanedContent = content.replace(codeBlockRegex, (match) =>
    " ".repeat(match.length),
  );

  for (const pattern of SOCIAL_MEDIA_PATTERNS) {
    const matches = cleanedContent.match(pattern.regex);
    if (matches) {
      urls.push(...matches);
    }
  }
  return urls;
}

function isAlreadyFixed(url: string): boolean {
  return REPLACEMENT_DOMAINS.some((domain) => url.includes(domain));
}

function replaceDomains(url: string): string {
  if (isAlreadyFixed(url)) {
    return url;
  }
  for (const pattern of SOCIAL_MEDIA_PATTERNS) {
    for (const domain of pattern.domains) {
      if (url.includes(domain)) {
        return url.replace(domain, pattern.replacement);
      }
    }
  }
  return url;
}

/*
 * SISTEMA DE TRADUCCIÓN DE TWITS DESACTIVADO
 * La API de fxtwitter/vxtwitter está caída, así que se desactiva la consulta de
 * idioma y el sufijo /es. Los enlaces de X siguen arreglándose con fixupx.com,
 * pero sin traducir. Descomentar este bloque cuando la API vuelva a funcionar.
 *
const TWITTER_URL_REGEX =
  /https?:\/\/(?:www\.)?\b(x|twitter)\b\.com\/([a-zA-Z0-9_]+)\/status\/(\d+)/im;

const SPANISH_STOPWORD_COUNT_THRESHOLD = 2;
const SPANISH_STOPWORD_REGEX =
  /\b(?:de|la|el|que|y|en|es|por|un|una|con|no|lo|se|los|las|del|para|como)\b/gi;

const TWEET_INFO_CACHE_TTL = 6 * 60 * 60 * 1000;

interface TwitterApiResponse {
  tweet?: {
    lang?: string | null;
    text?: string | null;
    author?: { screen_name?: string | null };
  };
  lang?: string | null;
  text?: string | null;
  user_screen_name?: string | null;
}

interface TweetInfo {
  lang: string | null;
  screenName: string | null;
  text: string | null;
  timestamp: number;
}

const tweetInfoCache = new Map<string, TweetInfo>();

function extractTwitterInfo(
  url: string,
): { id: string; handle: string } | null {
  const match = url.match(TWITTER_URL_REGEX);
  if (!match) {
    return null;
  }
  return { id: match[3], handle: match[2] };
}

function looksSpanish(text: string): boolean {
  const count = text.toLowerCase().match(SPANISH_STOPWORD_REGEX);
  return (count ? count.length : 0) >= SPANISH_STOPWORD_COUNT_THRESHOLD;
}

async function fetchTweetInfo(id: string): Promise<TweetInfo | null> {
  const cached = tweetInfoCache.get(id);
  if (cached && Date.now() - cached.timestamp < TWEET_INFO_CACHE_TTL) {
    return cached;
  }

  const endpoints: Array<() => Promise<Omit<TweetInfo, "timestamp"> | null>> = [
    async () => {
      const res = await fetch(`https://api.fxtwitter.com/status/${id}`, {
        headers: { "User-Agent": "vscbot-socialMediaLinkFix/1.0" },
      });
      if (!res.ok) {
        return null;
      }
      const json = (await res.json()) as TwitterApiResponse;
      const tweet = json.tweet;
      if (!tweet) {
        return null;
      }
      return {
        lang: typeof tweet.lang === "string" ? tweet.lang : null,
        screenName: tweet.author?.screen_name ?? null,
        text: typeof tweet.text === "string" ? tweet.text : null,
      };
    },
    async () => {
      const res = await fetch(`https://api.vxtwitter.com/status/${id}`, {
        headers: { "User-Agent": "vscbot-socialMediaLinkFix/1.0" },
      });
      if (!res.ok) {
        return null;
      }
      const json = (await res.json()) as TwitterApiResponse;
      if (!json) {
        return null;
      }
      return {
        lang: typeof json.lang === "string" ? json.lang : null,
        screenName: json.user_screen_name ?? null,
        text: typeof json.text === "string" ? json.text : null,
      };
    },
  ];

  for (const fetchEndpoint of endpoints) {
    try {
      const info = await fetchEndpoint();
      if (info) {
        const fullInfo: TweetInfo = { ...info, timestamp: Date.now() };
        tweetInfoCache.set(id, fullInfo);
        return fullInfo;
      }
    } catch {
      // try next endpoint
    }
  }
  return null;
}

async function fixTwitterUrl(url: string): Promise<string> {
  const info = extractTwitterInfo(url);
  if (!info) {
    return replaceDomains(url);
  }

  const tweetInfo = await fetchTweetInfo(info.id);
  const lang = tweetInfo?.lang;
  let needsTranslation = true;
  if (lang) {
    needsTranslation = !lang.toLowerCase().startsWith("es");
  } else if (tweetInfo?.text) {
    needsTranslation = !looksSpanish(tweetInfo.text);
  }

  const screenName = tweetInfo?.screenName || info.handle;
  const baseUrl = `https://fixupx.com/${screenName}/status/${info.id}`;
  return needsTranslation ? `${baseUrl}/es` : baseUrl;
}
*/

async function suppressEmbedsWithRetry(
  message: Message,
  retries = MAX_RETRIES,
  delay = RETRY_DELAY,
): Promise<boolean> {
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      await message.suppressEmbeds(true);
      return true;
    } catch (error: unknown) {
      const err = error as { code?: number; retry_after?: number };
      if (err.code === 50035 || err.code === 50013) {
        return false;
      }
      if (err.code === 429) {
        const retryAfter = err.retry_after || delay;
        await new Promise((resolve) => setTimeout(resolve, retryAfter));
        continue;
      }
      if (attempt === retries - 1) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  return false;
}

async function keepEmbedsSuppressed(
  message: Message,
  delays: number[],
): Promise<void> {
  try {
    let elapsed = 0;
    for (const delay of delays) {
      await sleep(delay - elapsed);
      elapsed = delay;
      const fetched = await message.channel.messages
        .fetch(message.id)
        .catch(() => null);
      if (fetched && fetched.embeds.length > 0) {
        await suppressEmbedsWithRetry(fetched);
      }
    }
  } catch {
    // Ignore fetch errors
  } finally {
    messagesNeedingEmbedSuppression.delete(message.id);
  }
}

async function processMessage(message: Message): Promise<void> {
  if (
    !message.guild ||
    !message.channel ||
    !(message.channel instanceof TextChannel)
  ) {
    return;
  }
  if (!message.content || message.content.trim() === "") {
    return;
  }
  if (message.author.bot) {
    return;
  }

  const urls = extractUrlsOutsideCodeBlocks(message.content);
  if (urls.length === 0) {
    return;
  }

  const candidates = urls.filter((url) => !isAlreadyFixed(url));
  const fixedUrls = candidates.map((url) => replaceDomains(url));
  const processedUrls = [...new Set(fixedUrls)];

  if (processedUrls.length === 0) {
    return;
  }

  const facebookUrls = processedUrls
    .filter((url) => url.includes(FACEBOOK_HANDLER_DOMAIN))
    .slice(0, MAX_FACEBOOK_LINKS);
  const otherUrls = processedUrls.filter(
    (url) => !url.includes(FACEBOOK_HANDLER_DOMAIN),
  );

  // Se suprimen los embeds del mensaje original de inmediato: el unfurl de
  // Facebook puede tardar más que todo el proceso del enlace de facebed.
  messagesNeedingEmbedSuppression.add(message.id);
  await suppressEmbedsWithRetry(message).catch(() => undefined);
  void keepEmbedsSuppressed(
    message,
    facebookUrls.length > 0
      ? EMBED_SUPPRESSION_DELAYS
      : [EMBED_SUPPRESSION_DELAY],
  );

  if (otherUrls.length > 0) {
    const replyContent = otherUrls
      .map((url) => `-# [${getLabel(url)}](${url})`)
      .join("\n");
    await message.reply({
      content: replyContent,
      allowedMentions: { repliedUser: false },
    });
  }

  // Facebook necesita esperar a que facebed tenga el video listo, así que va
  // en su propio flujo y no bloquea al resto de redes.
  for (const facebookUrl of facebookUrls) {
    await processFacebookUrl(message, facebookUrl);
  }
}

async function handleMessageUpdate(message: Message): Promise<void> {
  if (!messagesNeedingEmbedSuppression.has(message.id)) {
    return;
  }

  if (message.embeds?.length > 0) {
    await suppressEmbedsWithRetry(message);
    messagesNeedingEmbedSuppression.delete(message.id);
  }
}

export default {
  name: "socialMediaLinkFix",
  scope: "global",
  ignoreBots: true,
  allowEdited: false,
  execute: async function(message: Message, client: Client) {
    try {
      await processMessage(message);
    } catch (err) {
      client.errorLogger(err, client, "error", process.cwd() + " ");
    }
  },
  onMessageUpdate: async function(message: Message, client: Client) {
    try {
      await handleMessageUpdate(message);
    } catch (err) {
      client.errorLogger(err, client, "error", process.cwd() + " ");
    }
  },
} as Iautomod & {
  onMessageUpdate?: (message: Message, client: Client) => Promise<void>;
};
