import { mediaError } from "../../errors";
import { arenaChannelPath } from "../../utils/url";
import { fetchMediaPage, httpMediaType } from "./http";
import {
  httpUrl,
  number,
  record,
  text,
  type ChannelItem,
  type Info,
  type MediaAsset,
  type MediaSaveOptions,
  type ResolvedMedia,
} from "./metadata";

async function arenaData(path: string, source: string, signal?: AbortSignal): Promise<Info> {
  signal?.throwIfAborted();
  const body = await fetchMediaPage(
    `https://api.are.na/v3/${path}`,
    { Accept: "application/json", "User-Agent": "Outform" },
    source,
    signal,
  );
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    throw mediaError("Are.na returned unreadable metadata. Retry the URL later.", source);
  }
  if (!record(data)) throw mediaError("Are.na did not return public metadata for this URL.", source);
  return data;
}

function details(item: Info, source: string) {
  const id = String(item.id);
  const channel = item.type === "Channel";
  const image = record(item.image) ? item.image : {};
  const user = channel ? item.owner : item.user;
  const author = record(user) ? text(user.name) || text(user.username) || null : null;
  const description = record(item.description) ? text(item.description.plain) : "";
  const content = record(item.content) ? text(item.content.plain) : "";
  const created = Date.parse(text(item.created_at));
  const thumbnail = (record(image.small) ? httpUrl(image.small.src) : null) ?? httpUrl(image.src);
  const linkedUrl = record(item.source) ? httpUrl(item.source.url) : null;
  const filename = record(item.attachment) ? text(item.attachment.filename) : text(image.filename);
  return {
    id,
    source,
    ...(linkedUrl ? { linkedUrl } : {}),
    title: text(item.title) || filename || `Are.na ${channel ? "channel" : "block"} ${id}`,
    description: [description, content].filter(Boolean).join("\n\n"),
    author,
    uploadDate: Number.isFinite(created) ? new Date(created).toISOString().slice(0, 10) : null,
    thumbnail,
  };
}

function emptyResult(item: Info, source: string): ResolvedMedia {
  return {
    result: { platform: "arena", ...details(item, source), media: [], directory: null, issues: [] },
    transfers: new Map(),
  };
}

// Link blocks can store an animated capture. On attachments and embeds the image is only a poster.
type ArenaMedia = MediaAsset & { url: string };
function blockMedia(block: Info, index: number, thumbnail: string | null): ArenaMedia | null {
  const image = record(block.image) ? block.image : {};
  const attachment = record(block.attachment) ? block.attachment : {};
  const storedImage = block.type === "Image" || block.type === "Link";
  const file = block.type === "Attachment" ? httpMediaType(text(attachment.content_type)) : null;
  const kind = storedImage ? "image" : file?.kind;
  const url = httpUrl(storedImage ? image.src : attachment.url);
  if (block.state !== "available" || !kind || !url) return null;
  // Link captures can list square preview dimensions for a portrait GIF. The saved GIF header is authoritative.
  const useSize = storedImage && image.content_type !== "image/gif";
  const width = useSize ? number(image.width) : null;
  const height = useSize ? number(image.height) : null;
  return { id: String(block.id), index, kind, url, thumbnail, width, height, duration: null, file: null };
}

function addMedia({ result, transfers }: ResolvedMedia, asset: ArenaMedia) {
  const { index, url, width, height } = asset;
  result.media.push(asset);
  result.thumbnail ??= asset.thumbnail;
  transfers.set(index, { type: "http", candidates: [{ url, width, height }] });
}

function viewableChannel(item: Info): boolean {
  return item.type === "Channel" && (item.visibility === "public" || item.visibility === "closed");
}

function itemSource(item: Info): string {
  if (item.type !== "Channel") return `https://www.are.na/block/${item.id}`;
  const owner = record(item.owner) ? text(item.owner.slug) : "";
  const slug = text(item.slug);
  return owner && slug
    ? `https://www.are.na/${encodeURIComponent(owner)}/${encodeURIComponent(slug)}`
    : `https://api.are.na/v3/channels/${item.id}`;
}

// Validate pagination before exposing any item on a page. Consumers can stop at the item limit.
async function* channelPages(slug: string, source: string, signal?: AbortSignal): AsyncGenerator<unknown[]> {
  let count = 0;
  let expected: number | null = null;
  for (let page = 1; ; page++) {
    const { data, meta } = await arenaData(
      `channels/${slug}/contents?page=${page}&per=100&sort=position_desc`,
      source,
      signal,
    );
    if (
      !Array.isArray(data) ||
      !record(meta) ||
      meta.current_page !== page ||
      typeof meta.total_count !== "number" ||
      !Number.isSafeInteger(meta.total_count)
    )
      throw mediaError("Are.na returned an unreadable channel page. Retry the channel URL.", source);
    expected ??= meta.total_count;
    if (expected !== meta.total_count || count + data.length > expected || (!data.length && count < expected))
      throw mediaError("The Are.na channel changed while it was being read. Retry the channel URL.", source);

    count += data.length;
    const next = count === expected ? null : page + 1;
    if (meta.next_page !== next)
      throw mediaError("Are.na returned an incomplete channel. Retry the channel URL.", source);
    yield data;
    if (next === null) return;
  }
}

async function resolveChannel(
  source: string,
  owner: string,
  slug: string,
  { signal, maxItems, format }: MediaSaveOptions,
): Promise<ResolvedMedia> {
  const channel = await arenaData(`channels/${slug}`, source, signal);
  if (
    channel.type !== "Channel" ||
    channel.slug !== slug ||
    !Number.isSafeInteger(channel.id) ||
    (record(channel.owner) && channel.owner.slug && channel.owner.slug !== owner)
  )
    throw mediaError("Are.na did not return the requested channel. Check its URL.", source);
  // A closed channel is publicly readable. Only contributions are restricted.
  if (!viewableChannel(channel))
    throw mediaError("This Are.na channel is not public. Try a public channel URL.", source, "MEDIA_RESTRICTED");
  if (channel.state !== "available") throw mediaError("This Are.na channel is unavailable. Try again later.", source);

  const resolved = emptyResult(channel, source);
  const { result } = resolved;
  const entries: ChannelItem[] = [];
  result.channelItems = entries;
  const seen = new Map<string, number>();
  let index = 0;
  for await (const data of channelPages(slug, source, signal)) {
    for (const item of data) {
      index++;
      if (
        !record(item) ||
        !Number.isSafeInteger(item.id) ||
        !(viewableChannel(item) || (item.base_type === "Block" && item.visibility === "public"))
      ) {
        result.issues.push(mediaError(`Channel item ${index} is unavailable publicly.`, source).issue);
        continue;
      }
      const itemUrl = itemSource(item);
      const { thumbnail, ...info } = details(item, itemUrl);
      const entry: ChannelItem = { ...info, index, type: text(item.type), mediaIndex: null };
      entries.push(entry);
      // Keep subchannels, text, embeds and non-media files in the index without crawling external pages.
      if (item.type === "Channel") continue;
      const asset = blockMedia(item, index, thumbnail);
      if (!asset) {
        if (
          item.state !== "available" ||
          item.type === "Image" ||
          (item.type === "Attachment" && record(item.attachment) && httpMediaType(text(item.attachment.content_type)))
        )
          result.issues.push(
            mediaError(`Channel item ${index} has no available file. Retry its block URL later.`, itemUrl).issue,
          );
        continue;
      }
      if (format === "mp3" && asset.kind === "image") continue;
      entry.mediaIndex = seen.get(asset.url) ?? index;
      if (entry.mediaIndex !== index) continue;
      if (maxItems !== undefined && result.media.length >= maxItems)
        throw mediaError(`This channel exceeds the ${maxItems}-item limit.`, source, "LIMIT_EXCEEDED");
      seen.set(asset.url, index);
      addMedia(resolved, asset);
    }
  }
  return resolved;
}

export async function resolveArena(source: string, options: MediaSaveOptions): Promise<ResolvedMedia> {
  const path = new URL(source).pathname;
  const channel = arenaChannelPath(path);
  if (channel) return resolveChannel(source, channel.owner, channel.slug, options);
  const id = path.split("/")[2]!;
  const block = await arenaData(`blocks/${id}`, source, options.signal);
  if (block.base_type !== "Block" || typeof block.id !== "number" || String(block.id) !== id)
    throw mediaError("Are.na did not return the requested block. Check the block URL and try again.", source);
  if (block.visibility !== "public")
    throw mediaError("This Are.na block is not public. Try a public block URL.", source, "MEDIA_RESTRICTED");

  const resolved = emptyResult(block, source);
  const asset = blockMedia(block, 1, resolved.result.thumbnail);
  if (asset) addMedia(resolved, asset);
  else {
    const message =
      block.state === "processing"
        ? "Are.na is still processing this block. Try again later."
        : "This Are.na block has no supported public media. Use a block with a saved image, audio or video file.";
    resolved.result.issues.push(mediaError(message, source).issue);
  }
  return resolved;
}
