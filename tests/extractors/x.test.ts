import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { download, extract, inspect } from "../../src/api";
import { mediaError } from "../../src/errors";
import * as downloader from "../../src/extractors/media/yt-dlp";
import * as deps from "../../src/utils/deps";
import * as network from "../../src/utils/public-fetch";
import { mediaPlatform } from "../../src/utils/url";

const id = "9007199254740993123"; // Keep IDs larger than Number.MAX_SAFE_INTEGER intact.
const source = `https://x.com/creator/status/${id}?s=20`;
const photo = (n: number) => ({
  type: "photo",
  media_url_https: `https://pbs.twimg.com/media/photo_${n}.png`,
  original_info: { width: 1080, height: 1350 },
});
const original = (n: number) => `https://pbs.twimg.com/media/photo_${n}?format=png&name=orig`;
const video = {
  type: "video",
  media_url_https: "https://pbs.twimg.com/ext_tw_video_thumb/poster.jpg",
  video_info: {
    duration_millis: 12345,
    variants: [
      { content_type: "application/x-mpegURL", url: "https://video.twimg.com/m.m3u8" },
      { content_type: "video/mp4", bitrate: 250, url: "https://video.twimg.com/vid/480x600/v.mp4" },
      { content_type: "video/mp4", bitrate: 900, url: "https://video.twimg.com/vid/720x900/v.mp4" },
    ],
  },
};
const post = {
  id_str: id,
  user: { name: "Creator", screen_name: "creator" },
  created_at: "2026-12-14T15:30:00Z",
  text: "🌊 Waves https://t.co/post",
  display_text_range: [0, 7],
  mediaDetails: Array.from({ length: 12 }, (_, i) => photo(i + 1)),
  photos: [{ url: photo(1).media_url_https }],
  quoted_tweet: { mediaDetails: [photo(99)] },
};
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==",
  "base64",
);
const image = () => new Response(png, { headers: { "content-type": "image/png" } });

let directory: string;
let request: ReturnType<typeof spyOn<typeof network, "publicFetch">>;
let hasCommand: ReturnType<typeof spyOn<typeof deps, "hasCommand">>;
let videoInfo: ReturnType<typeof spyOn<typeof downloader, "loadYtDlpInfo">>;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "outform-x-"));
  hasCommand = spyOn(deps, "hasCommand").mockResolvedValue(false);
  videoInfo = spyOn(downloader, "loadYtDlpInfo").mockRejectedValue(new Error("Unexpected video lookup"));
  request = spyOn(network, "publicFetch").mockImplementation(async (input) => {
    const url = new URL(input);
    if (
      url.origin === "https://cdn.syndication.twimg.com" &&
      url.pathname === "/tweet-result" &&
      url.searchParams.get("id") === id &&
      url.searchParams.has("token")
    )
      return Response.json(post);
    if (url.hostname === "pbs.twimg.com") return image();
    throw new Error(`Unexpected request for ${url}`);
  });
});
afterEach(async () => {
  request.mockRestore();
  videoInfo.mockRestore();
  hasCommand.mockRestore();
  await rm(directory, { recursive: true, force: true });
});

describe("X and Twitter carousels", () => {
  test("reads the complete photo list, caption and author without fetching media or requiring video tools", async () => {
    expect(mediaPlatform("https://x.com/creator/status/123fake")).toBeNull();
    const link = `https://twitter.com/i/web/status/${id}/photo/3`;
    expect(await inspect(link)).toMatchObject({ type: "media", ready: true });
    expect(request).not.toHaveBeenCalled();
    const { json } = await extract(link, { publicOnly: true });
    expect(json).toMatchObject({
      platform: "x",
      id,
      source: link,
      author: "Creator",
      description: "🌊 Waves",
      uploadDate: "2026-12-14",
      issues: [],
    });
    if (json.type !== "media") throw new Error("Expected a media post");
    expect(json.media).toHaveLength(12);
    expect(json.media[11]).toMatchObject({
      index: 12,
      kind: "image",
      url: original(12),
      width: 1080,
      height: 1350,
      file: null,
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(hasCommand).not.toHaveBeenCalled();
  });

  test("downloads 12 originals once in order, ignoring duplicate photos and quoted media", async () => {
    const { json } = await download(source, { directory, publicOnly: true });
    expect(json.issues).toEqual([]);
    expect(request.mock.calls.slice(1).map(([url]) => url)).toEqual(post.mediaDetails.map((_, i) => original(i + 1)));
    expect(json.media[0]?.file).toEndWith(`001-${id}-1.png`);
    expect(json.media[11]?.file).toEndWith(`012-${id}-12.png`);
    expect(await readFile(json.media[11]!.file!)).toEqual(png);
    expect(JSON.parse(await readFile(join(json.directory!, "metadata.json"), "utf8"))).toEqual(json);
    expect(hasCommand).not.toHaveBeenCalled();
    expect(videoInfo).not.toHaveBeenCalled();
  });

  test("keeps a mixed post in order and selects an MP4 within the resolution limit, never its poster", async () => {
    request.mockResolvedValueOnce(Response.json({ ...post, mediaDetails: [photo(1), video, photo(3)] }));
    request.mockResolvedValueOnce(image());
    request.mockResolvedValueOnce(new Response("video", { headers: { "content-type": "video/mp4" } }));
    const { json } = await download(source, { directory, format: "original", resolution: 480 });
    expect(json.issues).toEqual([]);
    expect(json.media.map((item) => item.kind)).toEqual(["image", "video", "image"]);
    expect(json.media[1]).toMatchObject({ index: 2, width: 480, height: 600, duration: 12.345 });
    expect(request.mock.calls.slice(1).map(([url]) => url)).toEqual([
      original(1),
      video.video_info.variants[1]!.url,
      original(3),
    ]);
  });

  test("keeps the smallest video when every rendition is above the requested resolution", async () => {
    request.mockResolvedValueOnce(Response.json({ ...post, mediaDetails: [photo(1), video, photo(3)] }));
    request.mockResolvedValueOnce(image());
    request.mockResolvedValueOnce(new Response("video", { headers: { "content-type": "video/mp4" } }));
    const { json } = await download(source, { directory, format: "original", resolution: 240 });
    expect(json.media.map((item) => item.index)).toEqual([1, 2, 3]);
    expect(json.media[1]).toMatchObject({
      kind: "video",
      width: 480,
      height: 600,
      url: video.video_info.variants[1]!.url,
    });
    expect(json.issues).toEqual([]);
  });

  test("reports the required downloader before extracting explicit video URLs", async () => {
    const link = `https://x.com/creator/status/${id}/video/1`;
    const report = await inspect(link);
    expect(report.ready).toBe(false);
    expect(report.capabilities.extraction.dependency).toBe("yt-dlp");
    await expect(extract(link)).rejects.toMatchObject({ code: "MISSING_DEPENDENCY" });
    expect(request).not.toHaveBeenCalled();
  });

  test("tries the display photo if the original has the right MIME type but an invalid signature", async () => {
    request.mockResolvedValueOnce(Response.json({ ...post, mediaDetails: [photo(1)] }));
    request.mockResolvedValueOnce(new Response("bad image", { headers: { "content-type": "image/png" } }));
    const { json } = await download(source, { directory });
    expect(request.mock.calls.slice(1).map(([url]) => url)).toEqual([original(1), photo(1).media_url_https]);
    expect(json.issues).toEqual([]);
    expect(json.media[0]?.url).toBe(photo(1).media_url_https);
    expect(json.media[0]).toMatchObject({ width: 1, height: 1, artifact: { width: 1, height: 1 } });
    expect(await readFile(json.media[0]!.file!)).toEqual(png);
  });

  const stream = (key: string) => ({
    ...video,
    video_info: {
      variants: [
        { content_type: "application/x-mpegURL", url: `https://video.twimg.com/ext_tw_video/${key}/pu/pl/master.m3u8` },
      ],
    },
  });
  const entry = (key: string) => ({
    id: key,
    display_id: id,
    duration: Number(key),
    formats: [{ url: stream(key).video_info.variants[0]!.url, protocol: "m3u8_native", vcodec: "h264", acodec: "aac" }],
  });

  test("matches streaming slides by media ID in one lookup and ignores unrelated videos", async () => {
    hasCommand.mockResolvedValue(true);
    request.mockResolvedValueOnce(
      Response.json({ ...post, mediaDetails: [photo(1), stream("222"), photo(3), stream("444")] }),
    );
    videoInfo.mockResolvedValueOnce({ entries: [entry("999"), entry("444"), entry("222")] });
    const { json } = await extract(source, { publicOnly: true });
    if (json.type !== "media") throw new Error("Expected media");
    expect(json.media.map((item) => [item.index, item.kind, item.duration])).toEqual([
      [1, "image", null],
      [2, "video", 222],
      [3, "image", null],
      [4, "video", 444],
    ]);
    expect(json.issues).toEqual([]);
    expect(videoInfo).toHaveBeenCalledTimes(1);
    expect(videoInfo).toHaveBeenCalledWith(source, "x", source, undefined, true);
    expect(request).toHaveBeenCalledTimes(1);
  });

  test("never fills a missing streaming slide with a different video", async () => {
    hasCommand.mockResolvedValue(true);
    request.mockResolvedValueOnce(Response.json({ ...post, mediaDetails: [photo(1), stream("222")] }));
    videoInfo.mockResolvedValueOnce(entry("999"));
    const { json } = await extract(source);
    if (json.type !== "media") throw new Error("Expected media");
    expect(json.media.map((item) => item.kind)).toEqual(["image"]);
    expect(json.issues).toHaveLength(1);
    expect(videoInfo).toHaveBeenCalledTimes(1);
  });

  test("keeps the photo and a setup hint when the streaming video needs yt-dlp", async () => {
    request.mockResolvedValueOnce(Response.json({ ...post, mediaDetails: [photo(1), stream("222")] }));
    const { json } = await download(source, { directory, format: "original" });
    expect(json.issues[0]).toMatchObject({
      code: "MISSING_DEPENDENCY",
      dependency: "yt-dlp",
      setupCommand: "outform install youtube",
    });
    expect(json.media[0]?.file).toEndWith(`001-${id}-1.png`);
    expect(videoInfo).not.toHaveBeenCalled();
  });

  test("names the missing downloader for audio from a streaming slide", async () => {
    request.mockResolvedValueOnce(Response.json({ ...post, mediaDetails: [photo(1), stream("222")] }));
    await expect(download(source, { directory, format: "mp3" })).rejects.toMatchObject({
      code: "MISSING_DEPENDENCY",
      issue: { dependency: "yt-dlp" },
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(await readdir(directory)).toEqual([]);
  });

  test("a rate limit resolving a streaming slide stops the download", async () => {
    hasCommand.mockResolvedValue(true);
    request.mockResolvedValueOnce(Response.json({ ...post, mediaDetails: [photo(1), stream("222")] }));
    videoInfo.mockRejectedValueOnce(mediaError("Retry later.", source, "RATE_LIMITED"));
    await expect(download(source, { directory })).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(request).toHaveBeenCalledTimes(1);
    expect(await readdir(directory)).toEqual([]);
  });

  test("retains positions when slides are missing or unavailable and refuses unrelated URLs", async () => {
    request.mockResolvedValueOnce(
      Response.json({
        ...post,
        mediaDetails: [
          null,
          { ...photo(2), ext_media_availability: { status: "Unavailable" } },
          { ...photo(3), media_url_https: "https://pbs.twimg.com.example/media/other.jpg" },
          photo(4),
        ],
      }),
    );
    const { json } = await download(source, { directory });
    expect(json.issues).toHaveLength(3);
    expect(request.mock.calls.slice(1).map(([url]) => url)).toEqual([original(4)]);
    expect(json.media[0]?.file).toEndWith(`004-${id}-4.png`);
  });

  test("uses the supplied photo URL if the original is gone on a legacy embed", async () => {
    request.mockResolvedValueOnce(Response.json({ ...post, mediaDetails: undefined }));
    request.mockResolvedValueOnce(new Response(null, { status: 404 }));
    const { json } = await download(source, { directory });
    expect(json.issues).toEqual([]);
    // The fallback has no advertised dimensions. Read them from the saved PNG.
    expect(json.media[0]).toMatchObject({ url: photo(1).media_url_https, width: 1, height: 1 });
    expect(request.mock.calls.slice(1).map(([url]) => url)).toEqual([original(1), photo(1).media_url_https]);
  });

  test("an oversized original stops the carousel without reading its body or trying a fallback", async () => {
    const response = new Response(png, {
      headers: { "content-type": "image/png", "content-length": "5000" },
    });
    const cancel = spyOn(response.body!, "cancel");
    request.mockResolvedValueOnce(Response.json(post));
    request.mockResolvedValueOnce(response);
    const { json } = await download(source, { directory, maxBytes: 1000 });
    expect(json.issues[0]?.code).toBe("LIMIT_EXCEEDED");
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledTimes(2);
    expect(json.media.every((asset) => asset.file === null)).toBe(true);
    expect(await readdir(json.directory!)).toEqual(["metadata.json"]);
  });

  test("rejects over-limit carousels before creating a folder or requesting any images", async () => {
    await expect(download(source, { directory, maxItems: 4 })).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
    expect(request).toHaveBeenCalledTimes(1);
    expect(await readdir(directory)).toEqual([]);
  });

  test("keeps video-only posts on the existing public video extractor", async () => {
    hasCommand.mockResolvedValue(true);
    request.mockResolvedValueOnce(Response.json({ ...post, mediaDetails: [video], photos: [] }));
    videoInfo.mockResolvedValueOnce({ id, formats: [{ url: video.video_info.variants[1]!.url, vcodec: "h264" }] });
    const { json } = await extract(source, { publicOnly: true });
    expect(json).toMatchObject({ media: [{ kind: "video" }] });
    expect(videoInfo).toHaveBeenCalledWith(source, "x", source, undefined, true);
  });

  test("a direct X video only needs the audio conversion tools for MP3 export", async () => {
    request.mockResolvedValueOnce(Response.json({ ...post, mediaDetails: [video], photos: [] }));
    await expect(download(source, { directory, format: "mp3" })).rejects.toMatchObject({
      code: "MISSING_DEPENDENCY",
      issue: { dependency: "ffmpeg" },
    });
    expect(videoInfo).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(1);
  });

  test("a photo carousel cannot produce a soundtrack", async () => {
    await expect(download(source, { directory, format: "mp3" })).rejects.toMatchObject({ code: "MEDIA_UNAVAILABLE" });
    expect(request).toHaveBeenCalledTimes(1);
    expect(await readdir(directory)).toEqual([]);
  });

  test.each([
    [Response.json({ ...post, id_str: "123" }), "MEDIA_UNAVAILABLE"],
    [new Response(null, { status: 429 }), "RATE_LIMITED"],
    [new Response(null, { status: 404 }), "MEDIA_NOT_FOUND"],
  ] as const)("never switches to another post or retries a restricted response", async (response, code) => {
    hasCommand.mockResolvedValue(true);
    request.mockResolvedValueOnce(response);
    await expect(download(source, { directory })).rejects.toMatchObject({ code });
    expect(videoInfo).not.toHaveBeenCalled();
    expect(await readdir(directory)).toEqual([]);
  });
});
