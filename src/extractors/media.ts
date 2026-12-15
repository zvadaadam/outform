import { mkdir, mkdtemp, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { hasCommand } from "../utils/deps";
import { providedFfmpeg } from "../utils/process";
import { loginOnlyLink, mediaPlatform, shareLinkPlatform, type MediaPlatform } from "../utils/url";
import { logProgress, progressReporter, silentLogger, type ExtractLogger } from "../utils/log";
import { OutformError, mediaError, missingDependencyIssue, invalidOptionsIssue, stopsDownload } from "../errors";
import type { MediaAsset, MediaResult, MediaTransfer, ResolvedMedia, MediaSaveOptions } from "./media/metadata";
import { resolveArena } from "./media/arena";
import { resolveXGallery, xGalleryId } from "./media/x";
import { downloaderIssues, loadYtDlpInfo, resolveYtDlpInfo, downloadYtDlpMedia } from "./media/yt-dlp";
import { resolveTikTok } from "./media/tiktok";
import { resolvePinterest } from "./media/pinterest";
import { resolveSpotify, spotifyPost } from "./media/spotify";
import { downloadHttpMedia, resolveShareLink } from "./media/http";
import { checkDuration, convertMediaAudio, convertMediaVideo, hashMediaFile, verifyMediaFile } from "./media/files";
export type { MediaAsset, MediaResult } from "./media/metadata";

const platformNames: Partial<Record<MediaPlatform, string>> = { arena: "Are.na", x: "X" };

type Resolver = (url: string, options: MediaSaveOptions) => Promise<ResolvedMedia>;
const directResolvers: Partial<Record<MediaPlatform, Resolver>> = {
  arena: resolveArena,
  spotify: (url, options) => resolveSpotify(url, options.signal, options.preview),
};

export async function inspectMediaTools(url: string) {
  const platform = mediaPlatform(url);
  // A gallery can be read without yt-dlp. A streaming slide may need it later.
  if (platform && (directResolvers[platform] || (platform === "x" && xGalleryId(url)))) return [];
  return downloaderIssues(url, platform);
}

async function loadMedia(link: string, logger: ExtractLogger, options: MediaSaveOptions): Promise<ResolvedMedia> {
  const { signal, publicOnly = false, preview = false } = options;
  signal?.throwIfAborted();
  if (preview && (mediaPlatform(link) !== "spotify" || spotifyPost(link).kind !== "track"))
    throw new OutformError(invalidOptionsIssue("Preview downloads require an individual Spotify track URL."));
  let url = link;
  const shared = shareLinkPlatform(link);
  if (shared) {
    logProgress("Opening share link...", logger);
    url = await resolveShareLink(link, signal);
    // Only a post on the share link's own platform counts, never another site's address it redirects to.
    if (!loginOnlyLink(url) && (shareLinkPlatform(url) || mediaPlatform(url) !== shared))
      throw mediaError(
        `The share link led to ${url}, not to a post outform can save. It may have expired or need a login, which outform does not use. Open it in a browser and copy the post's address.`,
        link,
      );
  }
  const login = loginOnlyLink(url);
  if (login) throw mediaError(login, link, "LOGIN_REQUIRED");
  const platform = mediaPlatform(url);
  if (!platform)
    throw mediaError(
      "Use a public media URL from Are.na, Instagram, X/Twitter, TikTok, Pinterest, Spotify, Facebook, Reddit, Vimeo, or YouTube.",
      url,
    );
  const name = platformNames[platform] ?? platform;
  logProgress(`Reading public ${name} media...`, logger);
  const direct = directResolvers[platform];
  if (direct) return direct(url, options);
  if (platform === "x") {
    const gallery = await resolveXGallery(url, options);
    if (gallery) return gallery;
  }
  const [missing] = await downloaderIssues(url, platform);
  if (missing) throw new OutformError(missing);
  switch (platform) {
    case "tiktok":
      return resolveTikTok(url, signal, publicOnly);
    case "pinterest":
      return resolvePinterest(url, signal, publicOnly);
    default:
      return resolveYtDlpInfo(await loadYtDlpInfo(url, platform, url, signal, publicOnly), url, platform);
  }
}

export async function extractMedia(
  url: string,
  logger: ExtractLogger = silentLogger,
  signal?: AbortSignal,
  publicOnly = false,
): Promise<MediaResult> {
  return (await loadMedia(url, logger, { signal, publicOnly })).result;
}

function failureFor(error: unknown, source: string, signal?: AbortSignal): OutformError {
  if (signal?.aborted) {
    return signal.reason instanceof OutformError
      ? signal.reason
      : mediaError(
          "Download cancelled. Completed files are preserved; temporary files were removed.",
          source,
          "DOWNLOAD_CANCELLED",
        );
  }
  return OutformError.fromUnknown(error, {
    code: "DOWNLOAD_FAILED",
    capability: "media",
    urlType: "media",
    url: source,
    message: "The download could not be completed.",
  });
}

type DownloadOptions = MediaSaveOptions & { signal: AbortSignal };

async function operation(
  source: string,
  options: MediaSaveOptions,
  run: (options: DownloadOptions) => Promise<MediaResult>,
) {
  // A half-set or relative OUTFORM_FFMPEG/OUTFORM_FFPROBE is refused before any request is made.
  providedFfmpeg();
  for (const key of ["maxBytes", "maxDuration", "maxItems", "resolution", "timeoutMs"] as const) {
    const value = options[key];
    if (
      value !== undefined &&
      (!Number.isFinite(value) || value <= 0 || (key !== "maxDuration" && !Number.isSafeInteger(value)))
    )
      throw new OutformError(
        invalidOptionsIssue(`${key} must be a positive ${key === "maxDuration" ? "number" : "safe integer"}.`),
      );
  }
  if (options.format !== undefined && !["mp4", "mp3", "original"].includes(options.format))
    throw new OutformError(invalidOptionsIssue("format must be mp4, mp3, or original."));
  if (options.preview !== undefined && typeof options.preview !== "boolean")
    throw new OutformError(invalidOptionsIssue("preview must be a boolean."));
  if (options.verification !== undefined && !["probe", "decode"].includes(options.verification))
    throw new OutformError(invalidOptionsIssue("verification must be probe or decode."));
  if (options.timeoutMs !== undefined && options.timeoutMs > 2_147_483_647)
    throw new OutformError(invalidOptionsIssue("timeoutMs must not exceed 2147483647."));
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 15 * 60_000;
  const timer = setTimeout(
    () =>
      controller.abort(
        mediaError(`Download exceeded the ${timeoutMs}-millisecond time limit.`, source, "DOWNLOAD_TIMEOUT"),
      ),
    timeoutMs,
  );
  const signal = AbortSignal.any([controller.signal, ...(options.signal ? [options.signal] : [])]);
  try {
    signal.throwIfAborted();
    return await run({ ...options, format: options.format ?? (options.preview ? "original" : "mp4"), signal });
  } catch (error) {
    throw failureFor(error, source, signal);
  } finally {
    clearTimeout(timer);
  }
}

export async function downloadMedia(
  url: string,
  directory: string,
  logger: ExtractLogger = silentLogger,
  options: MediaSaveOptions = {},
): Promise<MediaResult> {
  return operation(url, options, async (controlled) => {
    const resolved = await loadMedia(url, logger, controlled);
    // Archive a channel in its source formats unless the caller asked for an export.
    const format = resolved.result.channelItems && options.format === undefined ? "original" : controlled.format;
    return saveMedia(resolved, directory, logger, { ...controlled, format });
  });
}

export async function convertAudioFile(
  input: string,
  directory: string,
  logger: ExtractLogger = silentLogger,
  options: MediaSaveOptions = {},
): Promise<MediaResult> {
  if (/^https?:\/\//i.test(input))
    throw new OutformError(
      invalidOptionsIssue('convertAudio accepts a local file. Use download(url, { format: "mp3" }) for a URL.'),
    );
  const source = resolve(input);
  return operation(source, { ...options, format: "mp3" }, async (controlled) => {
    const info = await stat(source);
    if (!info.isFile()) throw mediaError("Choose a local audio or video file.", source);
    const id = basename(source, extname(source));
    return saveMedia(
      {
        result: {
          platform: "local",
          id,
          title: basename(source),
          description: "",
          author: null,
          thumbnail: null,
          source,
          uploadDate: null,
          directory: null,
          issues: [],
          media: [
            {
              id,
              index: 1,
              kind: "audio",
              url: null,
              thumbnail: null,
              width: null,
              height: null,
              duration: null,
              file: null,
            },
          ],
        },
        transfers: new Map([[1, { type: "file", path: source }]]),
      },
      directory,
      logger,
      controlled,
    );
  });
}

async function acquireMedia(
  transfer: MediaTransfer,
  asset: MediaAsset,
  stage: string,
  url: string,
  options: DownloadOptions,
  progress: (fraction: number) => void,
): Promise<string> {
  if (transfer.type === "yt-dlp") return downloadYtDlpMedia(transfer.info, stage, url, options, progress);
  if (transfer.type === "file") return transfer.path;

  let failure: unknown = new Error("No media URL was returned.");
  for (const candidate of transfer.candidates) {
    try {
      const file = await downloadHttpMedia(candidate.url, asset.kind, stage, url, options, progress);
      // A CDN can send an error page with an image MIME type. Keep alternate URLs available until verification.
      if (asset.kind === "image")
        asset.artifact = await verifyMediaFile(file, asset.kind, url, options, options.signal, false);
      asset.url = candidate.url;
      asset.width = candidate.width ?? null;
      asset.height = candidate.height ?? null;
      return file;
    } catch (error) {
      options.signal.throwIfAborted();
      if (error instanceof OutformError && stopsDownload(error)) throw error;
      failure = error;
      for (const name of await readdir(stage)) await rm(join(stage, name), { force: true });
    }
  }
  throw failure;
}

/** Check native dependencies once per export, before creating any directories. */
async function checkExportTools({ result, transfers }: ResolvedMedia, options: MediaSaveOptions): Promise<boolean> {
  if (!result.media.some((asset) => asset.kind !== "image")) return false;
  const url = result.source;
  // Checked when the operation started; here only to name a provided file that is missing.
  const provided = providedFfmpeg();
  const exporting = options.format !== "original";
  const requiresProbe = exporting || options.maxDuration !== undefined || options.verification === "decode";
  const needsFfmpeg =
    exporting ||
    options.verification === "decode" ||
    [...transfers.values()].some((transfer) => transfer.type === "yt-dlp");
  const canProbe = await hasCommand("ffprobe");
  const missing =
    needsFfmpeg && !(await hasCommand("ffmpeg")) ? "ffmpeg" : !canProbe && requiresProbe ? "ffprobe" : null;
  if (missing) {
    const variable = `OUTFORM_${missing.toUpperCase()}`;
    const issue = missingDependencyIssue({
      capability: "media",
      dependency: missing,
      setupTarget: "ffmpeg",
      installHints: provided ? [`Set ${variable} to an executable ${missing} file`] : ["outform install ffmpeg"],
      message: provided
        ? `${variable} points to ${provided[missing]}, which is not an executable file.`
        : `${missing} is required for this export. Run \`outform install ffmpeg\` and retry.`,
      url,
      urlType: "media",
    });
    // outform install never replaces caller-provided executables.
    if (provided) delete issue.setupCommand;
    throw new OutformError(issue);
  }
  return canProbe;
}

interface ExportContext {
  url: string;
  local: boolean;
  canProbe: boolean;
  options: DownloadOptions;
  logger: ExtractLogger;
}

// Prepare a copy. Until the rename succeeds the manifest should describe the original source.
async function prepareMedia(
  transfer: MediaTransfer,
  original: MediaAsset,
  stage: string,
  { url, local, canProbe, options, logger }: ExportContext,
  progress: (fraction: number) => void,
) {
  const asset = { ...original };
  let file = await acquireMedia(transfer, asset, stage, url, options, progress);
  if (asset.kind !== "image" && options.format !== "original") {
    const audio = options.format === "mp3" || asset.kind === "audio";
    if (audio) logProgress("Preparing MP3 audio...", logger);
    const converted = audio
      ? await convertMediaAudio(file, stage, url, options, options.signal)
      : await convertMediaVideo(file, stage, url, options, options.signal, logger);
    asset.artifact = converted.artifact;
    if (converted.file !== file) {
      const { width, height, duration } = local ? converted.original : asset;
      asset.sourceMedia = {
        kind: local ? converted.original.kind : asset.kind,
        url: asset.url,
        width,
        height,
        duration,
      };
      asset.artifact.inputSha256 = await hashMediaFile(file, options.signal);
      asset.url = null;
    }
    asset.kind = audio ? "audio" : "video";
    asset.width = converted.artifact.width;
    asset.height = converted.artifact.height;
    asset.duration = converted.artifact.duration;
    file = converted.file;
  } else {
    asset.artifact ??= await verifyMediaFile(file, asset.kind, url, options, options.signal, canProbe);
    asset.duration ??= asset.artifact.duration;
    // The saved file can differ from the dimensions advertised for the post.
    if (asset.artifact.width && asset.artifact.height) {
      asset.width = asset.artifact.width;
      asset.height = asset.artifact.height;
    }
  }
  return { file, asset, sha256: asset.artifact.sha256 };
}

async function saveMedia(
  resolved: ResolvedMedia,
  directory: string,
  logger: ExtractLogger,
  options: DownloadOptions,
): Promise<MediaResult> {
  const { result, transfers } = resolved;
  const url = result.source;
  if (!result.media.length && !result.channelItems?.length)
    throw new OutformError(result.issues[0] ?? mediaError("No public media is available for download.", url).issue);
  if (options.format === "mp3") {
    result.media = result.media.filter((asset) => asset.kind !== "image");
    if (!result.media.length)
      throw mediaError("This post contains no audio or video. Photos cannot be converted to MP3.", url);
  }
  if (options.maxItems !== undefined && result.media.length > options.maxItems)
    throw mediaError(`This post exceeds the ${options.maxItems}-item limit.`, url, "LIMIT_EXCEEDED");
  const canProbe = await checkExportTools(resolved, options);
  const context = { url, local: result.platform === "local", canProbe, options, logger };
  options.signal.throwIfAborted();
  await mkdir(resolve(directory), { recursive: true });
  const safeId = result.id.replace(/[^\w-]/g, "_").slice(0, 80) || "post";
  result.directory = await mkdtemp(join(resolve(directory), `${result.platform}-${safeId}-`));
  const lastIndex = result.media.reduce((max, asset) => Math.max(max, asset.index), 0);
  const digits = Math.max(3, String(lastIndex).length);
  const channelHashes = result.channelItems ? new Map<string, number>() : null;
  const duplicates = new Map<number, number>();
  for (const [offset, asset] of result.media.entries()) {
    const stage = await mkdtemp(join(result.directory, ".download-"));
    try {
      options.signal.throwIfAborted();
      checkDuration(asset.duration, options, url);
      // Metadata-only entries and skipped photos retain source positions, but take no transfer time.
      const position = { item: offset + 1, items: result.media.length };
      const step = `${result.platform === "local" ? "Converting" : "Downloading"} ${asset.kind} ${position.item}/${position.items}...`;
      logProgress(step, logger, position);
      const progress = progressReporter(step, position, logger);
      const transfer = transfers.get(asset.index);
      if (!transfer) throw new Error("No download instructions were returned for this item.");
      const prepared = await prepareMedia(transfer, asset, stage, context, progress);
      options.signal.throwIfAborted();
      // Separate blocks can reference the same bytes via different CDN URLs.
      const previous = channelHashes?.get(prepared.sha256);
      if (previous !== undefined) {
        duplicates.set(asset.index, previous);
        continue;
      }
      const destination = join(
        result.directory,
        `${String(asset.index).padStart(digits, "0")}-${asset.id.replace(/[^\w-]/g, "_").slice(0, 80)}${extname(prepared.file)}`,
      );
      await rename(prepared.file, destination);
      result.media[offset] = { ...prepared.asset, file: destination };
      channelHashes?.set(prepared.sha256, asset.index);
    } catch (error) {
      const failure = failureFor(error, url, options.signal);
      const stop = stopsDownload(failure);
      const remaining = stop && offset + 1 < result.media.length ? " Remaining items were not attempted." : "";
      result.issues.push({ ...failure.issue, message: `Item ${asset.index}: ${failure.message}${remaining}` });
      if (stop) break;
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }
  if (result.channelItems && duplicates.size) {
    result.media = result.media.filter((asset) => !duplicates.has(asset.index));
    for (const item of result.channelItems)
      if (item.mediaIndex !== null) item.mediaIndex = duplicates.get(item.mediaIndex) ?? item.mediaIndex;
  }
  await writeFile(
    join(result.directory, "metadata.json"),
    JSON.stringify({ type: "media", ...result }, null, 2) + "\n",
  );
  return result;
}
