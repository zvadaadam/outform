import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";

export type UrlType = "youtube" | "web" | "pdf" | "media";
export type MediaPlatform =
  | "arena"
  | "instagram"
  | "x"
  | "tiktok"
  | "pinterest"
  | "facebook"
  | "reddit"
  | "vimeo"
  | "youtube"
  | "spotify";

/** An http(s) link, parsed; null for anything else, file:// included. */
export function webUrl(input: string): { url: URL; host: string; path: string } | null {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (!["http:", "https:"].includes(url.protocol)) return null;
  return { url, host: url.hostname.replace(/^(?:www|m|mobile)\./, ""), path: url.pathname };
}

/** Links that only redirect to a post. Outform follows them before reading the post. */
export function shareLinkPlatform(input: string): MediaPlatform | null {
  const parsed = webUrl(input);
  if (!parsed) return null;
  const { host, path } = parsed;
  if (host === "instagram.com" && /^\/share\/(?:reel\/)?[\w-]+\/?$/.test(path)) return "instagram";
  if (["reddit.com", "old.reddit.com"].includes(host) && /^\/r\/\w+\/s\/\w+\/?$/.test(path)) return "reddit";
  return null;
}

/** Why a link cannot be read anonymously, for links that only open after logging in. */
export function loginOnlyLink(input: string): string | null {
  const parsed = webUrl(input);
  if (!parsed) return null;
  const { host, path } = parsed;
  if (host === "instagram.com" && /^\/stories\//.test(path))
    return "Instagram stories need a login, which outform does not use. Save a public post or reel instead.";
  if (host === "facebook.com" && /^\/share\/p\/[\w-]+\/?$/.test(path))
    return "Facebook post share links open only after logging in, which outform does not do. Open the link in a browser and copy the post's own address; video posts work from their /videos/ or /reel/ address.";
  return null;
}

/** Are.na uses /owner/channel for collections and /block/id for individual items. */
export function arenaChannelPath(path: string): { owner: string; slug: string } | null {
  const match = /^\/([\w-]+)\/([\w-]+)\/?$/.exec(path);
  if (!match || /^(block|blog|developers|settings|search|support|about|help|explore|api)$/i.test(match[1]!))
    return null;
  return { owner: match[1]!, slug: match[2]! };
}

export function mediaPlatform(input: string): MediaPlatform | null {
  const parsed = webUrl(input);
  if (!parsed) return null;
  const { url, host, path } = parsed;
  const shared = shareLinkPlatform(input);
  if (shared) return shared;
  if (host === "are.na" && (/^\/block\/[1-9]\d*\/?$/.test(path) || arenaChannelPath(path))) return "arena";
  if (host === "instagram.com" && /^\/(?:[\w.]+\/)?(?:p|reel|reels|tv)\/[\w-]+/.test(path)) return "instagram";
  if (["x.com", "twitter.com"].includes(host) && /^\/(?:\w+|i\/web)\/status\/\d+(?:\/|$)/.test(path)) return "x";
  if (
    (host === "tiktok.com" && /^\/@[^/]+\/(?:video|photo)\/\d+/.test(path)) ||
    // yt-dlp follows TikTok short links itself.
    (host === "tiktok.com" && /^\/t\/\w+\/?$/.test(path)) ||
    ["vm.tiktok.com", "vt.tiktok.com"].includes(host)
  )
    return "tiktok";
  if (
    (/^(?:[a-z]{2}\.)?pinterest\.(?:com|co\.uk|ca|fr|de|com\.au|jp|es|it|co|com\.mx|pt|nl|ch|at|ie|in)$/.test(host) &&
      /^\/pin\/(?:[\w-]+--)?\d+/.test(path)) ||
    host === "pin.it"
  )
    return "pinterest";
  if (
    ["facebook.com", "fb.watch"].includes(host) &&
    (host === "fb.watch" ||
      /\/(?:videos|reel|watch)(?:\/|$)/.test(path) ||
      /^\/share\/[rv]\/[A-Za-z0-9]+\/?$/.test(path) ||
      (path === "/video.php" && url.searchParams.has("v")))
  )
    return "facebook";
  if (["reddit.com", "old.reddit.com"].includes(host) && /\/comments\/[\w]+/.test(path)) return "reddit";
  if (host === "player.vimeo.com" && /^\/video\/\d+(?:\/|$)/.test(path)) return "vimeo";
  if (host === "vimeo.com" && /^\/\d+(?:\/|$)/.test(path)) return "vimeo";
  if (host === "open.spotify.com" && /^\/(?:embed\/|intl-[a-z]{2}\/)?(?:episode|track)\/[A-Za-z0-9]{22}\/?$/.test(path))
    return "spotify";
  if (extractYouTubeId(input)) return "youtube";
  return null;
}

export function detectUrlType(url: string): UrlType {
  if (extractYouTubeId(url)) return "youtube";
  const platform = mediaPlatform(url);
  // A Reddit comments URL can be a text discussion; media download is explicit.
  if (platform && platform !== "reddit") return "media";
  if (/\.pdf(\?.*)?$/i.test(url)) return "pdf";
  return "web";
}

export function extractYouTubeId(input: string): string | null {
  const parsed = webUrl(input);
  if (!parsed) return null;
  const { url, path } = parsed;
  const host = url.hostname.toLowerCase();
  const id = (value: string | null | undefined) => (value && /^[\w-]{11}$/.test(value) ? value : null);
  if (host === "youtu.be") return id(path.split("/")[1]);
  if (host !== "youtube.com" && !host.endsWith(".youtube.com")) return null;
  // Share and app links put other parameters first, e.g. watch?app=desktop&v=… or watch?list=…&v=….
  if (path === "/watch") return id(url.searchParams.get("v"));
  return id(/^\/(?:embed|shorts|live)\/([^/]+)\/?$/.exec(path)?.[1]);
}

export function extractDomain(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "unknown";
  }
}

export function hashString(input: string): string {
  return createHash("sha256").update(input).digest("hex").slice(0, 8);
}

export function isValidUrl(input: string): boolean {
  try {
    new URL(input);
    return true;
  } catch {
    return false;
  }
}

export async function isValidSource(input: string): Promise<boolean> {
  if (isValidUrl(input)) return true;

  try {
    return (await stat(input)).isFile();
  } catch {
    return false;
  }
}
