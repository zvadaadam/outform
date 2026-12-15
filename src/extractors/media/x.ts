import { mediaError, stopsDownload, OutformError, type OutformIssue } from "../../errors";
import { hasCommand } from "../../utils/deps";
import { downloaderIssues, loadYtDlpInfo, resolveYtDlpInfo } from "./yt-dlp";
import { fetchMediaPage } from "./http";
import {
  httpUrl,
  number,
  record,
  records,
  text,
  type Info,
  type MediaCandidate,
  type MediaSaveOptions,
  type ResolvedMedia,
} from "./metadata";

function photoCandidates(item: Info): MediaCandidate[] {
  const url = text(item.media_url_https);
  const match = /^https:\/\/pbs\.twimg\.com\/media\/([\w-]+)(?:\.(jpg|jpeg|png|webp))?(?:\?.*)?$/.exec(url);
  if (!match) return [];
  const format = match[2] ?? new URL(url).searchParams.get("format");
  if (!format || !/^(jpg|jpeg|png|webp)$/.test(format)) return [{ url }];
  const original = `https://pbs.twimg.com/media/${match[1]}?format=${format}&name=orig`;
  const size = record(item.original_info) ? item.original_info : {};
  const best = { url: original, width: number(size.width), height: number(size.height) };
  return original === url ? [best] : [best, { url }];
}

// On mixed posts, a video occupies one slide. Its media_url_https is only a poster.
function videoCandidates(video: Info, options: MediaSaveOptions): MediaCandidate[] {
  const variants = records(video.variants)
    .filter((v) => v.content_type === "video/mp4" && /^https:\/\/video\.twimg\.com\//.test(text(v.url)))
    .sort((a, b) => (number(b.bitrate) ?? 0) - (number(a.bitrate) ?? 0));
  const candidates = variants.map((variant) => {
    const url = text(variant.url);
    const size = /\/(\d+)x(\d+)\//.exec(new URL(url).pathname);
    const width = size ? Number(size[1]) : null;
    const height = size ? Number(size[2]) : null;
    return { url, width, height };
  });
  const limit = options.resolution ?? (options.format === "mp4" ? 1080 : Infinity);
  const side = (candidate: MediaCandidate) => Math.min(candidate.width ?? 0, candidate.height ?? 0);
  const preferred = candidates.filter((candidate) => side(candidate) <= limit);
  // Match yt-dlp’s resolution preference when no rendition is small enough.
  return preferred.length ? preferred : candidates.sort((a, b) => side(a) - side(b)).slice(0, 1);
}

// The embed's playlist URL carries the same media ID that yt-dlp assigns to a video.
// Its playlist can also contain quoted posts, so matching by array position is unsafe.
function streamId(video: Info): string | undefined {
  for (const variant of records(video.variants)) {
    if (!/^application\/(?:x-mpegurl|vnd\.apple\.mpegurl)$/i.test(text(variant.content_type))) continue;
    const id = /^https:\/\/video\.twimg\.com\/(?:ext_tw_video|amplify_video)\/(\d+)\//.exec(text(variant.url))?.[1];
    if (id) return id;
  }
}

async function loadStreams(source: string, options: MediaSaveOptions): Promise<ResolvedMedia | OutformIssue> {
  const [missing] = await downloaderIssues(source, "x");
  if (missing) return missing;
  try {
    const info = await loadYtDlpInfo(source, "x", source, options.signal, options.publicOnly);
    return resolveYtDlpInfo(info, source, "x");
  } catch (error) {
    options.signal?.throwIfAborted();
    if (!(error instanceof OutformError) || stopsDownload(error)) throw error;
    return error.issue;
  }
}

export function xGalleryId(source: string): string | null {
  const path = new URL(source).pathname;
  if (/\/video\/\d+/.test(path)) return null;
  return /\/status\/(\d+)/.exec(path)?.[1] ?? null;
}

export async function resolveXGallery(source: string, options: MediaSaveOptions): Promise<ResolvedMedia | null> {
  const id = xGalleryId(source);
  if (!id) return null;

  // X's public embed derives this query parameter from the status ID. Keep the ID itself as a string.
  const token = ((Number(id) / 1e15) * Math.PI).toString(36).replace(/[.0]/g, "");
  const endpoint = `https://cdn.syndication.twimg.com/tweet-result?id=${id}&lang=en&token=${token}`;
  let post: unknown;
  try {
    post = JSON.parse(
      await fetchMediaPage(
        endpoint,
        { Accept: "application/json", "User-Agent": "Mozilla/5.0" },
        source,
        options.signal,
      ),
    );
  } catch (error) {
    options.signal?.throwIfAborted();
    // Let the existing video extractor handle posts that have no usable embed.
    if (error instanceof OutformError && error.code !== "MEDIA_UNAVAILABLE") throw error;
    if (await hasCommand("yt-dlp")) return null;
    if (error instanceof SyntaxError) throw mediaError("X returned unreadable post data. Try again later.", source);
    throw error;
  }
  if (!record(post) || !post.id_str) {
    if (await hasCommand("yt-dlp")) return null;
    throw mediaError("X did not return this public post. Check the URL or try again later.", source);
  }
  if (post.id_str !== id) throw mediaError("X returned a different post. Check the post URL and try again.", source);

  // photos duplicates mediaDetails and omits video positions. Only use it on older, photo-only embeds.
  const items =
    Array.isArray(post.mediaDetails) && post.mediaDetails.length
      ? post.mediaDetails
      : Array.isArray(post.photos)
        ? post.photos.map((photo) =>
            record(photo) ? { type: "photo", media_url_https: photo.url, original_info: photo } : null,
          )
        : [];
  const hasPhotos = items.some((item) => record(item) && item.type === "photo");
  // A public MP4 can supply the soundtrack directly, even on a video-only post.
  if (!items.length || (!hasPhotos && options.format !== "mp3")) return null;
  if (items.length > 50) throw mediaError("Use an X post with at most 50 media items.", source, "LIMIT_EXCEEDED");
  const user = record(post.user) ? post.user : {};
  const author = text(user.name) || text(user.screen_name) || null;
  const date = Date.parse(text(post.created_at));
  const caption = text(post.text);
  const range = post.display_text_range;
  const description =
    Array.isArray(range) && range.length === 2 && range.every(Number.isSafeInteger)
      ? Array.from(caption).slice(range[0], range[1]).join("")
      : caption;
  const resolved: ResolvedMedia = {
    result: {
      platform: "x",
      id,
      source,
      title: text(user.screen_name) ? `Post by @${user.screen_name}` : "X post",
      description,
      author,
      uploadDate: Number.isFinite(date) ? new Date(date).toISOString().slice(0, 10) : null,
      thumbnail: null,
      media: [],
      directory: null,
      issues: [],
    },
    transfers: new Map(),
  };
  const { result, transfers } = resolved;
  let streams: ResolvedMedia | OutformIssue | undefined;
  for (const [offset, raw] of items.entries()) {
    const item = record(raw) ? raw : {};
    const index = offset + 1;
    const availability = record(item.ext_media_availability) ? item.ext_media_availability.status : undefined;
    if (availability && availability !== "Available") {
      result.issues.push(mediaError(`X reports that item ${index} is unavailable.`, source).issue);
      continue;
    }
    const video =
      (item.type === "video" || item.type === "animated_gif") && record(item.video_info) ? item.video_info : null;
    const candidates = video ? videoCandidates(video, options) : item.type === "photo" ? photoCandidates(item) : [];
    const best = candidates[0];
    const key = !best && hasPhotos && video && streamId(video);
    if (key) {
      streams ??= await loadStreams(source, options);
      if ("code" in streams) {
        result.issues.push({ ...streams, message: `Item ${index}: ${streams.message}` });
        continue;
      }
      const match = streams.result.media.find((asset) => asset.kind === "video" && asset.id === key);
      const transfer = match && streams.transfers.get(match.index);
      if (match && transfer?.type === "yt-dlp" && transfer.info.id === key) {
        result.media.push({ ...match, id: `${id}-${index}`, index });
        result.thumbnail ??= match.thumbnail;
        transfers.set(index, transfer);
        continue;
      }
    }
    if (!best) {
      if (!hasPhotos) return null; // Let yt-dlp handle streaming-only video posts.
      result.issues.push(
        mediaError(`No public photo or compatible video was available for item ${index}.`, source).issue,
      );
      continue;
    }
    const thumbnail = httpUrl(item.media_url_https);
    result.thumbnail ??= thumbnail;
    const ms = number(video?.duration_millis);
    result.media.push({
      id: `${id}-${index}`,
      index,
      kind: video ? "video" : "image",
      url: best.url,
      thumbnail,
      width: best.width ?? null,
      height: best.height ?? null,
      duration: ms === null ? null : ms / 1000,
      file: null,
    });
    transfers.set(index, { type: "http", candidates });
  }
  if (options.format === "mp3" && streams && "code" in streams && result.media.every((asset) => asset.kind === "image"))
    throw new OutformError(streams);
  return resolved;
}
