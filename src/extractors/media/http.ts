import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { publicFetch } from "../../utils/public-fetch";
import type { MediaAsset, MediaSaveOptions } from "./metadata";
import { mediaError, mediaSourceFailure } from "../../errors";
import { loginOnlyLink, mediaPlatform, shareLinkPlatform } from "../../utils/url";

export async function fetchMediaPage(
  input: string | URL,
  headers: Record<string, string>,
  source: string,
  signal?: AbortSignal,
): Promise<string> {
  let response: Response;
  try {
    response = await publicFetch(input, {
      headers,
      signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]),
    });
  } catch {
    signal?.throwIfAborted();
    throw mediaError(
      "Could not reach the media page. Check your connection and retry later; only public media servers are allowed.",
      source,
    );
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw mediaSourceFailure(`HTTP ${response.status}`, source);
  }
  try {
    return await response.text();
  } catch {
    signal?.throwIfAborted();
    throw mediaError("The media page could not be read completely. Retry the original post URL later.", source);
  }
}

// Instagram answers share links with an error page unless the request looks like a browser navigation.
const SHARE_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  Accept: "text/html",
  "Sec-Fetch-Dest": "document",
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Site": "none",
};

/**
 * Follow a share link's redirects (public addresses only, a few hops) to the first address that names a post, or a page
 * that needs a login, and return that address without requesting it: the post's own page may refuse anonymous visits
 * even though its address is all outform needs. A link that ends anywhere else returns the last page it reached.
 * The address comes back without its query or fragment: Instagram's `igsh` there identifies who shared the post.
 */
export async function resolveShareLink(link: string, signal?: AbortSignal): Promise<string> {
  let url = new URL(link);
  const bare = () => `${url.origin}${url.pathname}`;
  for (let hop = 0; hop < 5; hop++) {
    let response: Response;
    try {
      response = await publicFetch(url, {
        headers: SHARE_HEADERS,
        redirect: "manual",
        signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]),
      });
    } catch {
      signal?.throwIfAborted();
      throw mediaError(
        "Could not open the share link. Check your connection and retry later; only public servers are allowed.",
        link,
      );
    }
    await response.body?.cancel();
    const location = response.headers.get("location");
    if (!location) {
      if (!response.ok) throw mediaSourceFailure(`HTTP ${response.status}`, link);
      return bare();
    }
    url = new URL(location, url);
    if ((mediaPlatform(url.href) && !shareLinkPlatform(url.href)) || loginOnlyLink(url.href)) return bare();
  }
  return bare();
}

const extensions: Record<MediaAsset["kind"], Record<string, string>> = {
  image: {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif",
    "image/avif": "avif",
  },
  audio: {
    "audio/mpeg": "mp3",
    "audio/mp3": "mp3",
    "audio/mp4": "m4a",
    "audio/aac": "aac",
    "audio/ogg": "ogg",
    "audio/flac": "flac",
    "audio/wav": "wav",
  },
  video: {
    "video/mp4": "mp4",
    "video/quicktime": "mov",
    "video/webm": "webm",
    "video/x-matroska": "mkv",
    "video/mpeg": "mpeg",
    "video/x-msvideo": "avi",
    "video/ogg": "ogv",
  },
};

export function httpMediaType(contentType: string | null): { kind: MediaAsset["kind"]; extension: string } | null {
  const mime = contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
  const kind = mime.split("/")[0];
  if (kind !== "image" && kind !== "audio" && kind !== "video") return null;
  const extension = extensions[kind][mime];
  return extension ? { kind, extension } : null;
}

export async function downloadHttpMedia(
  url: string,
  kind: MediaAsset["kind"],
  directory: string,
  referer: string,
  options: MediaSaveOptions,
  progress: (fraction: number) => void,
): Promise<string> {
  const response = await publicFetch(url, {
    headers: { "User-Agent": "Mozilla/5.0", Referer: referer },
    signal: AbortSignal.any([
      AbortSignal.timeout(kind === "image" ? 60_000 : (options.timeoutMs ?? 15 * 60_000)),
      ...(options.signal ? [options.signal] : []),
    ]),
  });
  const mime = response.headers.get("content-type");
  const media = httpMediaType(mime);
  if (!response.ok || !response.body || media?.kind !== kind) {
    await response.body?.cancel();
    if (!response.ok) throw mediaSourceFailure(`HTTP ${response.status}`, referer);
    throw new Error(
      `The site returned ${mime || "an unknown content type"} instead of ${kind}. It may be an access-check page. Retry the original post URL later.`,
    );
  }
  const file = join(directory, `media.${media.extension}`);
  let received = 0;
  const length = Number(response.headers.get("content-length"));
  const maxBytes = Math.min(kind === "image" ? 50 * 1024 * 1024 : Infinity, options.maxBytes ?? Infinity);
  if (length > maxBytes) {
    await response.body.cancel();
    throw mediaError(`Media exceeds the ${maxBytes}-byte limit.`, referer, "LIMIT_EXCEEDED");
  }
  const limit = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      if (length > 0) progress(received / length);
      callback(
        received > maxBytes ? mediaError(`Media exceeds the ${maxBytes}-byte limit.`, referer, "LIMIT_EXCEEDED") : null,
        chunk,
      );
    },
  });
  await pipeline(
    Readable.fromWeb(response.body as import("node:stream/web").ReadableStream),
    limit,
    createWriteStream(file, { flags: "wx" }),
    { signal: options.signal },
  );
  if (!received) throw new Error("The media response was empty.");
  if (length && length !== received) throw new Error("The media download was incomplete.");
  return file;
}
