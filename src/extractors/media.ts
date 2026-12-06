import { mkdir, mkdtemp, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { hasCommand } from "../utils/deps";
import { providedFfmpeg } from "../utils/process";
import { loginOnlyLink, mediaPlatform, shareLinkPlatform, type MediaPlatform } from "../utils/url";
import { logProgress, progressReporter, silentLogger, type ExtractLogger } from "../utils/log";
import { OutformError, mediaError, missingDependencyIssue, invalidOptionsIssue } from "../errors";
import type { MediaResult, ResolvedMedia, MediaSaveOptions } from "./media/metadata";
import { loadYtDlpInfo, resolveYtDlpInfo, downloadYtDlpMedia } from "./media/yt-dlp";
import { resolveTikTok } from "./media/tiktok";
import { resolvePinterest } from "./media/pinterest";
import { resolveSpotify, spotifyPost } from "./media/spotify";
import { downloadHttpMedia, resolveShareLink } from "./media/http";
import { checkDuration, convertMediaAudio, convertMediaVideo, hashMediaFile, verifyMediaFile } from "./media/files";
export type { MediaAsset, MediaResult } from "./media/metadata";

export function mediaDependencies(platform: MediaPlatform | null): string[] {
  if (platform === "spotify") return [];
  return platform === "youtube" ? ["yt-dlp", "deno"] : ["yt-dlp"];
}

async function loadMedia(
  link: string,
  logger: ExtractLogger,
  { signal, publicOnly = false, preview = false }: Pick<MediaSaveOptions, "signal" | "publicOnly" | "preview">,
): Promise<ResolvedMedia> {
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
      "Use a post or video URL from Instagram, X/Twitter, TikTok, Pinterest, Spotify, Facebook, Reddit, Vimeo, or YouTube.",
      url,
    );
  for (const dependency of mediaDependencies(platform)) {
    if (!(await hasCommand(dependency)))
      throw new OutformError(
        missingDependencyIssue({
          capability: "media",
          dependency,
          setupTarget: "youtube",
          installHints: ["outform install youtube"],
          url,
          urlType: "media",
        }),
      );
  }
  logProgress(`Reading public ${platform} media...`, logger);
  switch (platform) {
    case "tiktok":
      return resolveTikTok(url, signal, publicOnly);
    case "pinterest":
      return resolvePinterest(url, signal, publicOnly);
    case "spotify":
      return resolveSpotify(url, signal, preview);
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

async function operation(
  source: string,
  options: MediaSaveOptions,
  run: (options: MediaSaveOptions & { signal: AbortSignal }) => Promise<MediaResult>,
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
  return operation(url, options, async (controlled) =>
    saveMedia(await loadMedia(url, logger, controlled), directory, logger, controlled),
  );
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

async function saveMedia(
  { result, transfers }: ResolvedMedia,
  directory: string,
  logger: ExtractLogger,
  options: MediaSaveOptions & { signal: AbortSignal },
): Promise<MediaResult> {
  const url = result.source;
  if (!result.media.length)
    throw new OutformError(result.issues[0] ?? mediaError("No public media is available for download.", url).issue);
  if (options.format === "mp3") {
    result.media = result.media.filter((asset) => asset.kind !== "image");
    if (!result.media.length)
      throw mediaError("This post contains no audio or video. Photos cannot be converted to MP3.", url);
  }
  if (options.maxItems !== undefined && result.media.length > options.maxItems)
    throw mediaError(`This post exceeds the ${options.maxItems}-item limit.`, url, "LIMIT_EXCEEDED");
  const nativeFiles = result.media.some((asset) => asset.kind !== "image");
  // Checked when the operation started; here only to name a provided file that is missing.
  const provided = nativeFiles ? providedFfmpeg() : null;
  const exporting = nativeFiles && options.format !== "original";
  const needsFfmpeg =
    exporting ||
    (nativeFiles && options.verification === "decode") ||
    [...transfers.values()].some((transfer) => transfer.type === "yt-dlp");
  const canProbe = nativeFiles && (await hasCommand("ffprobe"));
  const missing =
    needsFfmpeg && !(await hasCommand("ffmpeg"))
      ? "ffmpeg"
      : nativeFiles &&
          !canProbe &&
          (exporting || options.maxDuration !== undefined || options.verification === "decode")
        ? "ffprobe"
        : null;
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
  await mkdir(resolve(directory), { recursive: true });
  const safeId = result.id.replace(/[^\w-]/g, "_").slice(0, 80) || "post";
  result.directory = await mkdtemp(join(resolve(directory), `${result.platform}-${safeId}-`));
  const lastIndex = Math.max(...result.media.map((asset) => asset.index));
  for (const asset of result.media) {
    const stage = await mkdtemp(join(result.directory, ".download-"));
    try {
      options.signal.throwIfAborted();
      checkDuration(asset.duration, options, url);
      const step = `${result.platform === "local" ? "Converting" : "Downloading"} ${asset.kind} ${asset.index}/${lastIndex}...`;
      const position = { item: asset.index, items: lastIndex };
      logProgress(step, logger, position);
      const progress = progressReporter(step, position, logger);
      const transfer = transfers.get(asset.index);
      if (!transfer) throw new Error("No download instructions were returned for this item.");
      let file: string;
      if (transfer.type === "yt-dlp") file = await downloadYtDlpMedia(transfer.info, stage, url, options, progress);
      else if (transfer.type === "file") file = transfer.path;
      else {
        if (asset.kind === "video") throw new Error("Direct video downloads are not supported by this provider.");
        let saved: string | undefined;
        let failure: unknown = new Error("No media URL was returned.");
        for (const candidate of transfer.candidates) {
          try {
            saved = await downloadHttpMedia(candidate.url, asset.kind, stage, url, options, progress);
            asset.url = candidate.url;
            asset.width = candidate.width ?? null;
            asset.height = candidate.height ?? null;
            break;
          } catch (error) {
            options.signal.throwIfAborted();
            if (error instanceof OutformError && ["RATE_LIMITED", "LIMIT_EXCEEDED"].includes(error.code)) throw error;
            failure = error;
            for (const name of await readdir(stage)) await rm(join(stage, name), { force: true });
          }
        }
        if (!saved) throw failure;
        file = saved;
      }
      if (asset.kind !== "image" && options.format !== "original") {
        const audio = options.format === "mp3" || asset.kind === "audio";
        if (audio) logProgress("Preparing MP3 audio...", logger);
        const converted = audio
          ? await convertMediaAudio(file, stage, url, options, options.signal)
          : await convertMediaVideo(file, stage, url, options, options.signal, logger);
        asset.artifact = converted.artifact;
        if (converted.file !== file) {
          asset.sourceMedia = {
            kind: result.platform === "local" ? converted.original.kind : asset.kind,
            url: asset.url,
            width: result.platform === "local" ? converted.original.width : asset.width,
            height: result.platform === "local" ? converted.original.height : asset.height,
            duration: result.platform === "local" ? converted.original.duration : asset.duration,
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
        asset.artifact = await verifyMediaFile(file, asset.kind, url, options, options.signal, canProbe);
        asset.duration ??= asset.artifact.duration;
        // The details describe the best rendition; a resolution limit can save a smaller one.
        if (asset.kind === "video" && asset.artifact.width && asset.artifact.height) {
          asset.width = asset.artifact.width;
          asset.height = asset.artifact.height;
        }
      }
      options.signal.throwIfAborted();
      const destination = join(
        result.directory,
        `${String(asset.index).padStart(3, "0")}-${asset.id.replace(/[^\w-]/g, "_").slice(0, 80)}${extname(file)}`,
      );
      await rename(file, destination);
      asset.file = destination;
    } catch (error) {
      const failure = failureFor(error, url, options.signal);
      delete asset.artifact;
      result.issues.push({ ...failure.issue, message: `Item ${asset.index}: ${failure.message}` });
      if (["RATE_LIMITED", "DOWNLOAD_CANCELLED", "DOWNLOAD_TIMEOUT", "LIMIT_EXCEEDED"].includes(failure.code)) {
        result.issues[result.issues.length - 1]!.message += " Remaining items were not attempted.";
        break;
      }
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }
  await writeFile(
    join(result.directory, "metadata.json"),
    JSON.stringify({ type: "media", ...result }, null, 2) + "\n",
  );
  return result;
}
