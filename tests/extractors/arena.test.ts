import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { download, extract, inspect } from "../../src/api";
import * as deps from "../../src/utils/deps";
import * as network from "../../src/utils/public-fetch";
import { detectUrlType, mediaPlatform } from "../../src/utils/url";

const source = "https://www.are.na/block/424242";
const api = "https://api.are.na/v3/blocks/424242";
const original = "https://cdn.example/original.gif?123";
const thumbnail = "https://cdn.example/small.jpg";
// Two frames on a 1×2 canvas.
const gif = Buffer.from(
  "R0lGODlhAQACAIAAAAAAAP///yH5BAAKAAAALAAAAAABAAIAAAICRAoAIfkEAAoAAAAsAAAAAAEAAgAAAgIMCgA7",
  "base64",
);
const block = {
  id: 424242,
  base_type: "Block",
  type: "Link",
  visibility: "public",
  state: "available",
  title: "An animated capture",
  created_at: "2023-08-07T12:21:48Z",
  description: { plain: "Saved on Are.na" },
  user: { name: "Collector" },
  source: { url: "https://www.instagram.com/p/external/" },
  image: { src: original, content_type: "image/gif", width: 432, height: 432, small: { src: thumbnail } },
};

let directory: string;
let request: ReturnType<typeof spyOn<typeof network, "publicFetch">>;
let hasCommand: ReturnType<typeof spyOn<typeof deps, "hasCommand">>;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "outform-arena-"));
  hasCommand = spyOn(deps, "hasCommand").mockResolvedValue(false);
  request = spyOn(network, "publicFetch").mockImplementation(async (url) => {
    if (url === api) return Response.json(block);
    if (url === original) return new Response(gif, { headers: { "content-type": "image/gif" } });
    throw new Error(`Unexpected request for ${url}`);
  });
});
afterEach(async () => {
  request.mockRestore();
  hasCommand.mockRestore();
  await rm(directory, { recursive: true, force: true });
});

describe("Are.na public blocks", () => {
  test("reads block metadata without downloading the image and leaves other pages alone", async () => {
    expect(mediaPlatform(source)).toBe("arena");
    for (const url of [
      `${source}/extra`,
      "https://are.na/user",
      "https://are.na/developers/explore",
      "https://are.na/blog/example",
      "https://are.na/artist/collection/extra",
      "https://are.na/block/abc",
      "https://are.na.example/block/424242",
    ]) {
      expect(detectUrlType(url)).toBe("web");
    }
    const url = "https://are.na/block/424242/?share=example#top";
    expect(await inspect(url)).toMatchObject({ type: "media", ready: true });
    expect(request).not.toHaveBeenCalled();
    request.mockResolvedValueOnce(Response.json({ ...block, type: "Image" }));
    const { json, markdown, text } = await extract(url, { publicOnly: true });
    expect(json).toMatchObject({
      platform: "arena",
      source: url,
      linkedUrl: block.source.url,
      id: "424242",
      author: "Collector",
      uploadDate: "2023-08-07",
      title: block.title,
      description: block.description.plain,
      thumbnail,
      issues: [],
      media: [{ kind: "image", url: original, width: null, height: null, file: null }],
    });
    expect(markdown).toContain(block.source.url);
    expect(text).toContain(block.source.url);
    expect(request.mock.calls.map(([url]) => url)).toEqual([api]);
  });

  test("saves the original GIF on a link block and reports its actual dimensions", async () => {
    const { json } = await download(source, { directory, publicOnly: true });
    expect(request.mock.calls.map(([url]) => url)).toEqual([api, original]);
    expect(hasCommand).not.toHaveBeenCalled();
    expect(json.issues).toEqual([]);
    const asset = json.media[0]!;
    expect(asset).toMatchObject({
      kind: "image",
      url: original,
      width: 1,
      height: 2,
      artifact: { contentType: "image/gif", verification: "signature", width: 1, height: 2, bytes: gif.length },
    });
    expect(asset.file).toEndWith("001-424242.gif");
    expect(await readFile(asset.file!)).toEqual(gif);
    expect(JSON.parse(await readFile(join(json.directory!, "metadata.json"), "utf8"))).toEqual(json);
  });

  test.each([
    ["video", "video/mp4", "mp4"],
    ["audio", "audio/mpeg", "mp3"],
  ] as const)("saves %s attachments in their original format without the poster", async (kind, mime, ext) => {
    const url = "https://cdn.example/attachment";
    request.mockResolvedValueOnce(
      Response.json({ ...block, type: "Attachment", attachment: { url, content_type: mime } }),
    );
    request.mockResolvedValueOnce(new Response("media", { headers: { "content-type": mime + "; charset=binary" } }));
    const { json } = await download(source, { directory, format: "original" });
    expect(request.mock.calls.map(([url]) => url)).toEqual([api, url]);
    expect(json.issues).toEqual([]);
    expect(json.media[0]).toMatchObject({
      kind,
      url,
      width: null,
      height: null,
      artifact: { verification: "transport" },
    });
    expect(json.media[0]?.file).toEndWith("." + ext);
  });

  test.each([
    { type: "Embed" },
    { type: "Attachment", attachment: { url: "https://cdn.example/doc.pdf", content_type: "application/pdf" } },
    { type: "Link", image: { small: { src: thumbnail } } },
    { type: "Image", state: "processing" },
    { type: "Text", content: { plain: "A note" } },
  ])("keeps metadata and declines to save unavailable media for %j", async (fields) => {
    request.mockImplementation(async () => Response.json({ ...block, ...fields }));
    const { json } = await extract(source);
    expect(json).toMatchObject({ title: block.title, media: [], issues: [{ code: "MEDIA_UNAVAILABLE" }] });
    if (fields.type === "Text") expect(json).toMatchObject({ description: expect.stringContaining("A note") });
    await expect(download(source, { directory })).rejects.toMatchObject({ code: "MEDIA_UNAVAILABLE" });
    expect(request.mock.calls.map(([url]) => url)).toEqual([api, api]);
    expect(await readdir(directory)).toEqual([]);
  });

  test("rejects a poster served in place of a video attachment", async () => {
    const attachment = { url: "https://cdn.example/movie", content_type: "video/mp4" };
    request.mockResolvedValueOnce(Response.json({ ...block, type: "Attachment", attachment }));
    request.mockResolvedValueOnce(new Response(gif, { headers: { "content-type": "image/gif" } }));
    const { json } = await download(source, { directory, format: "original" });
    expect(json.media[0]?.file).toBeNull();
    expect(json.issues[0]?.code).toBe("DOWNLOAD_FAILED");
    expect(await readdir(json.directory!)).toEqual(["metadata.json"]);
  });

  test.each([
    [Response.json({ ...block, visibility: "private" }), "MEDIA_RESTRICTED"],
    [Response.json({ ...block, id: 123 }), "MEDIA_UNAVAILABLE"],
    [new Response("<html>login</html>"), "MEDIA_UNAVAILABLE"],
    [new Response(null, { status: 404 }), "MEDIA_NOT_FOUND"],
    [new Response(null, { status: 429 }), "RATE_LIMITED"],
  ] as const)("rejects an inaccessible or mismatched block", async (response, code) => {
    request.mockResolvedValueOnce(response);
    await expect(download(source, { directory })).rejects.toMatchObject({ code });
    expect(request).toHaveBeenCalledTimes(1);
    expect(await readdir(directory)).toEqual([]);
  });
});

const channelUrl = "https://www.are.na/curator/work-in-motion/?view=grid";
const channelApi = "https://api.are.na/v3/channels/work-in-motion";
const channel = {
  type: "Channel",
  id: 21,
  slug: "work-in-motion",
  title: "Work in motion",
  owner: { name: "The curator", slug: "curator" },
  state: "available",
  visibility: "closed",
};
function page(data: unknown[], current = 1, total = data.length, next: number | null = null) {
  return Response.json({ data, meta: { current_page: current, total_count: total, next_page: next } });
}
const note = { ...block, id: 20, type: "Text", content: { plain: "Study the transitions" } };
const clip = {
  ...block,
  id: 30,
  type: "Attachment",
  attachment: { content_type: "video/mp4", url: "https://cdn.example/clip" },
};

describe("Are.na channels", () => {
  test("reads every page in display order, indexing text, embeds and nested channels without fetching them", async () => {
    expect(await inspect(channelUrl)).toMatchObject({ type: "media", ready: true });
    expect(request).not.toHaveBeenCalled();
    request.mockResolvedValueOnce(Response.json(channel));
    request.mockResolvedValueOnce(page([block, note], 1, 5, 2));
    request.mockResolvedValueOnce(
      page([{ ...channel, id: 22, slug: "nested" }, { ...block, type: "Embed", id: 12 }, clip], 2, 5),
    );
    const result = await extract(channelUrl, { publicOnly: true });
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      channelApi,
      channelApi + "/contents?page=1&per=100&sort=position_desc",
      channelApi + "/contents?page=2&per=100&sort=position_desc",
    ]);
    expect(result.json).toMatchObject({
      platform: "arena",
      id: "21",
      title: channel.title,
      author: "The curator",
      source: channelUrl,
      issues: [],
      media: [
        { index: 1, kind: "image", url: original },
        { index: 5, kind: "video", url: clip.attachment.url },
      ],
      channelItems: [
        { index: 1, mediaIndex: 1, source, linkedUrl: block.source.url, author: "Collector", uploadDate: "2023-08-07" },
        { index: 2, mediaIndex: null, type: "Text" },
        { index: 3, mediaIndex: null, source: "https://www.are.na/curator/nested" },
        { index: 4, mediaIndex: null, type: "Embed" },
        { index: 5, mediaIndex: 5, type: "Attachment" },
      ],
    });
    expect(result.markdown).toContain("Study the transitions");
    expect(result.text).toContain("https://www.are.na/curator/nested");
  });

  test("archives original files without tools and points duplicate URLs and identical bytes at a single file", async () => {
    request.mockResolvedValueOnce(Response.json({ ...channel, visibility: "public" }));
    const copy = { ...block, id: 5, image: { src: "https://cdn.example/copy.gif" } };
    request.mockResolvedValueOnce(page([block, { ...block, id: 2 }, copy, { ...copy, id: 6 }, note, clip]));
    for (let n = 0; n < 2; n++)
      request.mockResolvedValueOnce(new Response(gif, { headers: { "Content-Type": "image/gif" } }));
    request.mockResolvedValueOnce(new Response("sample", { headers: { "Content-Type": "video/mp4" } }));
    const { json } = await download(channelUrl, { directory, publicOnly: true });
    expect(request.mock.calls.slice(2).map(([url]) => url)).toEqual([original, copy.image.src, clip.attachment.url]);
    expect(json.issues).toEqual([]);
    expect(json.channelItems?.map((i) => i.mediaIndex)).toEqual([1, 1, 1, 1, null, 6]);
    expect(json.media.map((m) => m.index)).toEqual([1, 6]);
    expect((await readdir(json.directory!)).sort()).toEqual(["001-424242.gif", "006-30.mp4", "metadata.json"]);
    expect(await readFile(json.media[0]!.file!)).toEqual(gif);
    expect(JSON.parse(await readFile(join(json.directory!, "metadata.json"), "utf8"))).toEqual(json);
  });

  test("keeps the complete index for a text-only channel", async () => {
    request.mockResolvedValueOnce(Response.json(channel));
    request.mockResolvedValueOnce(page([note]));
    const { json } = await download(channelUrl, { directory });
    expect(json.channelItems?.[0]?.description).toContain("Study the transitions");
    expect(json.media).toEqual([]);
    expect(await readdir(json.directory!)).toEqual(["metadata.json"]);
  });

  test("keeps an index with valid notes and a processing image even when no files are ready", async () => {
    request.mockResolvedValueOnce(Response.json(channel));
    request.mockResolvedValueOnce(page([note, { ...block, type: "Image", state: "processing" }]));
    const { json } = await download(channelUrl, { directory });
    expect(json.issues).toHaveLength(1);
    expect(json.channelItems?.[0]?.description).toContain("Study the transitions");
    expect(json.media).toEqual([]);
    expect(JSON.parse(await readFile(join(json.directory!, "metadata.json"), "utf8"))).toEqual(json);
  });

  test("counts transfers for progress while preserving the original index in paths and metadata", async () => {
    request.mockResolvedValueOnce(Response.json(channel));
    const notes = Array.from({ length: 99 }, (_, i) => ({ ...note, id: i + 1 }));
    request.mockResolvedValueOnce(page([...notes, block]));
    const starts: string[] = [];
    const { json } = await download(channelUrl, {
      directory,
      logger: {
        progress(_, pos) {
          if (pos && pos.percent === undefined) starts.push(`${pos.item}/${pos.items}`);
        },
      },
    });
    expect(starts).toEqual(["1/1"]);
    expect(json.media[0]?.file).toEndWith("100-424242.gif");
    expect(json.channelItems?.at(-1)?.mediaIndex).toBe(100);
  });

  test("does not apply the 50-item post limit to channels and can refuse large downloads before transferring files", async () => {
    const items = Array.from({ length: 101 }, (_, i) => ({
      ...block,
      id: i + 1,
      image: { src: `https://cdn.example/${i}.gif` },
    }));
    for (let i = 0; i < 2; i++) {
      request.mockResolvedValueOnce(Response.json(channel));
      request.mockResolvedValueOnce(page(items.slice(0, 100), 1, 101, 2));
      request.mockResolvedValueOnce(page(items.slice(100), 2, 101));
    }
    const { json } = await extract(channelUrl);
    if (json.type !== "media") throw new Error("Expected channel media");
    expect(json.media).toHaveLength(101);
    await expect(download(channelUrl, { directory, maxItems: 100 })).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
    expect(request).toHaveBeenCalledTimes(6);
    expect(await readdir(directory)).toEqual([]);
  });

  test("audio limits count only distinct audio and video transfers", async () => {
    request.mockResolvedValueOnce(Response.json(channel));
    request.mockResolvedValueOnce(page([note, block, clip, { ...clip, id: 33 }]));
    await expect(download(channelUrl, { directory, format: "mp3", maxItems: 1 })).rejects.toMatchObject({
      code: "MISSING_DEPENDENCY",
      issue: { dependency: "ffmpeg" },
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(await readdir(directory)).toEqual([]);
  });

  test("a changed page count cannot silently truncate the channel index", async () => {
    request.mockResolvedValueOnce(Response.json(channel));
    request.mockResolvedValueOnce(page([note], 1, 2, 2));
    request.mockResolvedValueOnce(page([block, clip], 2, 3));
    await expect(download(channelUrl, { directory })).rejects.toMatchObject({ code: "MEDIA_UNAVAILABLE" });
    expect(request).toHaveBeenCalledTimes(3);
    expect(await readdir(directory)).toEqual([]);
  });

  test("stops pagination as soon as the requested item limit is exceeded", async () => {
    request.mockResolvedValueOnce(Response.json(channel));
    request.mockResolvedValueOnce(page([block, clip], 1, 3, 2));
    await expect(download(channelUrl, { directory, maxItems: 1 })).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
    expect(request).toHaveBeenCalledTimes(2);
    expect(await readdir(directory)).toEqual([]);
  });

  test("never exposes private items and keeps positions for public files", async () => {
    request.mockResolvedValueOnce(Response.json(channel));
    request.mockResolvedValueOnce(page([{ ...block, title: "secret", visibility: "private" }, block]));
    const { json } = await download(channelUrl, { directory });
    expect(json.issues).toHaveLength(1);
    expect(json.media[0]?.index).toBe(2);
    expect(await readFile(join(json.directory!, "metadata.json"), "utf8")).not.toContain("secret");
  });

  test.each([
    [{ ...channel, visibility: "private" }, "MEDIA_RESTRICTED"],
    [{ ...channel, slug: "wrong" }, "MEDIA_UNAVAILABLE"],
    [{ ...channel, owner: { slug: "other" } }, "MEDIA_UNAVAILABLE"],
  ] as const)("refuses mismatched and private channels before reading any contents", async (data, code) => {
    request.mockResolvedValueOnce(Response.json(data));
    await expect(download(channelUrl, { directory })).rejects.toMatchObject({ code });
    expect(request).toHaveBeenCalledTimes(1);
    expect(await readdir(directory)).toEqual([]);
  });

  test.each([null, 1, 3])("rejects a missing, repeated or skipped page (%s)", async (next) => {
    request.mockResolvedValueOnce(Response.json(channel));
    request.mockResolvedValueOnce(page([block], 1, 3, next));
    await expect(download(channelUrl, { directory })).rejects.toMatchObject({ code: "MEDIA_UNAVAILABLE" });
    expect(request).toHaveBeenCalledTimes(2);
    expect(await readdir(directory)).toEqual([]);
  });
});
