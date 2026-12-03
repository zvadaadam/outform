import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { createManagedTools } from "../fixtures/tools";

const roots: string[] = [];
const source = "https://www.instagram.com/p/test/";
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==",
  "base64",
);
const downloader = `#!/bin/sh
printf '%s\\n' "$*" >> "$OUTFORM_TEST_CALLS"
if [ -n "$OUTFORM_TEST_FAILURE" ]; then
  printf '%s\\n' "ERROR: $OUTFORM_TEST_FAILURE" >&2
  exit 1
fi
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) shift; output="$1" ;;
    --load-info-json) downloading=1 ;;
  esac
  shift
done
if [ -n "$downloading" ] && [ -n "$OUTFORM_TEST_PROGRESS" ]; then
  printf '%s\\n' '[info] video: Downloading 1 format(s): 0' '[outform-progress] downloading 100 1000 NA NA NA 0' \\
    '[outform-progress] downloading 500 1000 NA NA NA 0' '[outform-progress] downloading 800 1000 NA NA NA 0'
fi
if [ -n "$downloading" ]; then
  printf 'incomplete video' > "$(/usr/bin/dirname "$output")/media.mp4"
  printf '%s\\n' 'ERROR: fragment 3 not found, unable to continue' >&2
  exit 1
fi
/bin/cat "$OUTFORM_TEST_METADATA"
`;

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture(entries: unknown[], videoTools = false, metadataOverrides: Record<string, unknown> = {}) {
  const tools = await createManagedTools(videoTools ? ["yt-dlp", "ffmpeg", "ffprobe"] : ["yt-dlp"], {
    "yt-dlp": downloader,
  });
  roots.push(tools.root);
  const metadata = join(tools.root, "source.json");
  await writeFile(
    metadata,
    JSON.stringify({
      id: "../../post",
      title: "A carousel",
      description: "The full caption.",
      uploader: "Creator",
      entries,
      ...metadataOverrides,
    }),
  );
  const preload = join(tools.root, "local-network-fixture.ts");
  await writeFile(
    preload,
    `import { mock } from "bun:test";
    // A clock that advances one second at each reading, so progress timing needs no real waits.
    if (process.env.OUTFORM_TEST_CLOCK) { let now = 0; Date.now = () => (now += 1000); }
    mock.module(${JSON.stringify(resolve("src/utils/public-fetch.ts"))}, () => ({
      // The module also exports fetchLink, which web pages and PDFs use; here it is a plain fetch.
      fetchLink: (url, { headers, signal }) => globalThis.fetch(url, { headers, redirect: "follow", signal }),
      publicFetch: async (url, options) => {
      if (options.redirect === "manual") {
        const calls = process.env.OUTFORM_TEST_SHARE_CALLS;
        if (calls) require("node:fs").appendFileSync(calls, String(url) + " " + JSON.stringify(options.headers) + "\\n");
        const location = JSON.parse(process.env.OUTFORM_TEST_SHARES || "{}")[String(url)];
        return location ? new Response(null, { status: 302, headers: { location } }) : new Response("page");
      }
      const failure = process.env.OUTFORM_TEST_PAGE_FAILURE;
      if (failure === "network") throw new Error("fetch failed: internal details");
      if (failure === "body") return new Response(new ReadableStream({start(controller) { controller.error(new Error("body failure")); }}));
      if (failure === "invalid") return new Response('<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">{broken}</script>');
      if (failure) return new Response("Unavailable", {status:Number(failure)});
      return globalThis.fetch(url, options);
    } }));`,
  );
  const calls = join(tools.root, "calls");
  const env = {
    ...process.env,
    ...tools.env,
    NO_COLOR: "1",
    OUTFORM_TEST_METADATA: metadata,
    OUTFORM_TEST_CALLS: calls,
  };
  const run = async (args: string[], overrides = {}) => {
    const proc = Bun.spawn([process.execPath, "--preload", preload, ...args], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...env, ...overrides },
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exit, data: JSON.parse(stdout) };
  };
  return { tools, calls, run, output: join(tools.root, "downloads") };
}

function photo(id: string, url: string) {
  return { id, thumbnails: [{ url }] };
}

describe("social CLI and API downloads", () => {
  test("saves original image bytes, ordered filenames and manifest; repeat runs preserve old files", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response(png, { headers: { "Content-Type": "image/png" } }) });
    try {
      const f = await fixture([photo("../one", server.url.href), photo("two", server.url.href)]);
      const args = ["src/bin.ts", "download", source, "--output", f.output, "--json"];
      const first = await f.run(args);
      expect(first.exit).toBe(0);
      expect(first.stderr).toContain("Downloading image 1/2");
      expect(first.data.type).toBe("media");
      expect(first.data.author).toBe("Creator");
      expect(first.data.media.map((m: { index: number }) => m.index)).toEqual([1, 2]);
      const file = first.data.media[0].file;
      expect(file.startsWith(resolve(f.output) + "/")).toBe(true);
      expect(await readFile(file)).toEqual(png);
      expect(JSON.parse(await readFile(join(first.data.directory, "metadata.json"), "utf8"))).toEqual(first.data);
      expect(await readdir(first.data.directory)).toHaveLength(3);
      const second = await f.run(args);
      expect(second.data.directory).not.toBe(first.data.directory);
      expect(await readFile(file)).toEqual(png);
      const calls = await readFile(f.calls, "utf8");
      expect(calls).toContain("--ignore-config");
      expect(calls).not.toMatch(/--cookies|--username|--password/);
    } finally {
      server.stop(true);
    }
  });

  test("keeps successful files and returns exit 1 with a useful issue for an HTML download", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: (request) =>
        new URL(request.url).pathname === "/ok"
          ? new Response(png, { headers: { "Content-Type": "image/png" } })
          : new Response("<html>Login</html>", { headers: { "Content-Type": "text/html" } }),
    });
    try {
      const f = await fixture([
        photo("one", new URL("/ok", server.url).href),
        photo("two", new URL("/bad", server.url).href),
      ]);
      const result = await f.run(["src/bin.ts", "download", source, "--output", f.output, "--json"]);
      expect(result.exit).toBe(1);
      expect(result.data.media[0].file).toBeString();
      expect(result.data.media[1].file).toBeNull();
      expect(result.data.issues[0].code).toBe("DOWNLOAD_FAILED");
      expect(result.data.issues[0].message).toContain("text/html");
      expect(await readdir(result.data.directory)).toHaveLength(2);
    } finally {
      server.stop(true);
    }
  });

  test("extract() reads metadata without downloading and download() remains quiet by default", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response(png, { headers: { "Content-Type": "image/png" } }) });
    try {
      const f = await fixture([photo("one", server.url.href)]);
      const extracted = await f.run([
        "-e",
        `import { extract } from './src/index.ts'; console.log(JSON.stringify((await extract(${JSON.stringify(source)})).json))`,
      ]);
      expect(extracted.stderr).toBe("");
      expect(extracted.data.directory).toBeNull();
      expect(extracted.data.media[0].file).toBeNull();
      const saved = await f.run([
        "-e",
        `import { download, render } from './src/index.ts'; console.log(render(await download(${JSON.stringify(source)}, {directory: ${JSON.stringify(f.output)}}), 'json'))`,
      ]);
      expect(saved.stderr).toBe("");
      expect(saved.data.media[0].file).toBeString();
    } finally {
      server.stop(true);
    }
  });

  test("publicOnly keeps yt-dlp to the sites it has an extractor for; without it, its arguments are as before", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response(png, { headers: { "Content-Type": "image/png" } }) });
    try {
      const f = await fixture([photo("one", server.url.href)]);
      // The arguments of the one metadata call (the one without --load-info-json) that a script makes.
      const metadataCall = async (code: string) => {
        await rm(f.calls, { force: true });
        await f.run(["-e", `import { extract, download } from './src/index.ts'; ${code}; console.log("{}")`]);
        const lines = (await readFile(f.calls, "utf8")).trim().split("\n");
        return lines.filter((line) => !line.includes("--load-info-json"));
      };
      const [link, directory] = [JSON.stringify(source), JSON.stringify(f.output)];
      for (const code of [
        `await extract(${link}, { publicOnly: true })`,
        `await download(${link}, { directory: ${directory}, publicOnly: true })`,
      ]) {
        const calls = await metadataCall(code);
        expect(calls).toHaveLength(1);
        expect(calls[0]).toContain("--use-extractors default,-generic ");
      }
      for (const code of [`await extract(${link})`, `await download(${link}, { directory: ${directory} })`]) {
        const calls = await metadataCall(code);
        expect(calls).toHaveLength(1);
        expect(calls[0]).not.toContain("--use-extractors");
      }
    } finally {
      server.stop(true);
    }
  });

  test("falls back to another source image when the original URL has expired", async () => {
    const requested: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: (request) => {
        const path = new URL(request.url).pathname;
        requested.push(path);
        return path === "/original"
          ? new Response("Expired", { status: 403 })
          : new Response(png, { headers: { "Content-Type": "image/png" } });
      },
    });
    try {
      const original = new URL("/original", server.url).href;
      const alternate = new URL("/available", server.url).href;
      const f = await fixture([
        {
          id: "photo",
          thumbnail: original,
          thumbnails: [
            { url: original, width: 200, height: 200 },
            { url: alternate, width: 1, height: 1 },
          ],
        },
      ]);
      const result = await f.run(["src/bin.ts", "download", source, "--output", f.output, "--json"]);
      expect(result.exit).toBe(0);
      expect(requested).toEqual(["/original", "/available"]);
      expect(result.data.media[0].url).toBe(alternate);
      expect(result.data.media[0].width).toBe(1);
      expect(await readFile(result.data.media[0].file)).toEqual(png);
    } finally {
      server.stop(true);
    }
  });

  test("reports anonymous-access failure without prompting for cookies", async () => {
    const f = await fixture([]);
    const result = await f.run(["src/bin.ts", "download", source, "--json"], {
      OUTFORM_TEST_FAILURE: "Login required",
    });
    expect(result.exit).toBe(1);
    expect(result.data.issues[0].code).toBe("LOGIN_REQUIRED");
    expect(result.data.issues[0].message).toContain("does not connect accounts");
    expect(result.stdout).not.toContain("--cookies-from-browser");
  });

  test.each([
    ["This post is private. Use --cookies for authentication", "MEDIA_RESTRICTED", "private or limited"],
    ["HTTP Error 429: Too Many Requests. Login required", "RATE_LIMITED", "Wait a few minutes"],
    ["This video has been removed", "MEDIA_NOT_FOUND", "missing or removed"],
    ["This format is DRM protected", "MEDIA_PROTECTED", "copy-protected"],
    ["Not available in your country", "MEDIA_RESTRICTED", "age or location"],
    ["HTTP Error 403: Forbidden", "MEDIA_RESTRICTED", "does not necessarily mean"],
    ["Connection timed out", "MEDIA_UNAVAILABLE", "Check your connection"],
    ["Cannot parse data; please report this issue on yt-dlp", "MEDIA_UNAVAILABLE", "exact reason is unknown"],
  ])("explains %s without raw downloader instructions", async (failure, code, message) => {
    const f = await fixture([]);
    const result = await f.run(["src/bin.ts", "download", source, "--json"], { OUTFORM_TEST_FAILURE: failure });
    expect(result.exit).toBe(1);
    expect(result.data.issues[0].code).toBe(code);
    expect(result.data.issues[0].message).toContain(message);
    expect(result.data.issues[0].message).not.toContain("--cookies");
  });

  test("keeps the rate-limit reason on a failed carousel item", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: (request) =>
        new URL(request.url).pathname === "/ok"
          ? new Response(png, { headers: { "Content-Type": "image/png" } })
          : new Response("Too many requests", { status: 429 }),
    });
    try {
      const f = await fixture([
        photo("one", new URL("/ok", server.url).href),
        {
          id: "two",
          thumbnail: new URL("/limited", server.url).href,
          thumbnails: [{ url: new URL("/limited", server.url).href }, { url: new URL("/ok", server.url).href }],
        },
        photo("three", new URL("/ok", server.url).href),
      ]);
      const result = await f.run(["src/bin.ts", "download", source, "--output", f.output, "--json"]);
      expect(result.exit).toBe(1);
      expect(result.data.issues[0].code).toBe("RATE_LIMITED");
      expect(result.data.issues[0].message).toContain("Item 2");
      expect(result.data.issues[0].message).toContain("Remaining items were not attempted");
      expect(result.data.media[2].file).toBeNull();
      expect(result.stderr).toContain("Download incomplete: 1 file(s) saved");
      expect(result.stderr).toContain(result.data.directory);
      expect(result.data.media[0].file).toBeString();
    } finally {
      server.stop(true);
    }
  });

  test.each([
    ["pinterest", "429", "RATE_LIMITED", "Wait a few minutes"],
    ["tiktok", "429", "RATE_LIMITED", "Wait a few minutes"],
    ["pinterest", "403", "MEDIA_RESTRICTED", "denied access"],
    ["tiktok", "403", "MEDIA_RESTRICTED", "denied access"],
    ["pinterest", "network", "MEDIA_UNAVAILABLE", "Check your connection"],
    ["tiktok", "network", "MEDIA_UNAVAILABLE", "Check your connection"],
    ["pinterest", "body", "MEDIA_UNAVAILABLE", "could not be read completely"],
    ["tiktok", "body", "MEDIA_UNAVAILABLE", "could not be read completely"],
    ["pinterest", "invalid", "MEDIA_UNAVAILABLE", "unreadable gallery metadata"],
    ["tiktok", "invalid", "MEDIA_UNAVAILABLE", "unreadable photo metadata"],
  ])("explains supplemental %s page failure: %s", async (platform, failure, code, message) => {
    const f = await fixture([], false, { id: "123" });
    const url =
      platform === "pinterest" ? "https://www.pinterest.com/pin/123/" : "https://www.tiktok.com/@creator/photo/123";
    const result = await f.run(["src/bin.ts", "download", url, "--json"], { OUTFORM_TEST_PAGE_FAILURE: failure });
    expect(result.exit).toBe(1);
    expect(result.data.issues[0].code).toBe(code);
    expect(result.data.issues[0].message).toContain(message);
    expect(result.data.issues[0].message).not.toContain("internal details");
  });

  test("rejects incomplete segmented video and removes staged files", async () => {
    const f = await fixture(
      [
        {
          id: "video",
          formats: [{ url: "https://cdn.example/video.m3u8", protocol: "m3u8_native", vcodec: "h264", acodec: "aac" }],
        },
      ],
      true,
    );
    const result = await f.run(["src/bin.ts", "download", source, "--output", f.output, "--json"]);
    expect(result.exit).toBe(1);
    expect(result.data.media[0].file).toBeNull();
    expect(result.data.issues[0].code).toBe("DOWNLOAD_FAILED");
    expect(result.data.issues[0].message).toContain("segment was unavailable");
    expect(await readdir(result.data.directory)).toEqual(["metadata.json"]);
    expect(await readFile(f.calls, "utf8")).toContain("--abort-on-unavailable-fragments");
  });

  test("YouTube download reports missing Deno with the installation command", async () => {
    const f = await fixture([]);
    const result = await f.run(["src/bin.ts", "download", "https://youtu.be/abc123def45", "--json"]);
    expect(result.exit).toBe(1);
    expect(result.data.issues[0].code).toBe("MISSING_DEPENDENCY");
    expect(result.data.issues[0].dependency).toBe("deno");
    expect(result.data.issues[0].setupCommand).toBe("outform install youtube");
  });

  test("video downloads report missing ffmpeg before creating output", async () => {
    const f = await fixture([
      { id: "video", formats: [{ url: "https://cdn.example/video.mp4", vcodec: "h264", acodec: "aac" }] },
    ]);
    const result = await f.run(["src/bin.ts", "download", source, "--output", f.output, "--json"]);
    expect(result.exit).toBe(1);
    expect(result.data.issues[0].code).toBe("MISSING_DEPENDENCY");
    expect(result.data.issues[0].dependency).toBe("ffmpeg");
    expect(await readdir(f.tools.root)).not.toContain("downloads");
  });

  test("missing managed downloader is a structured dependency error", async () => {
    const f = await fixture([]);
    const result = await f.run(["src/bin.ts", "download", source, "--json"], {
      OUTFORM_TOOLS_DIR: join(f.tools.root, "missing"),
    });
    expect(result.exit).toBe(1);
    expect(result.data.issues[0].code).toBe("MISSING_DEPENDENCY");
    expect(result.data.issues[0].dependency).toBe("yt-dlp");
  });
  test("audio mode rejects photo-only posts before creating files or requesting FFmpeg", async () => {
    const f = await fixture([photo("one", "https://cdn.example/photo.jpg")]);
    const result = await f.run(["src/bin.ts", "download", source, "--audio", "--output", f.output, "--json"]);
    expect(result.exit).toBe(1);
    expect(result.data.issues[0].code).toBe("MEDIA_UNAVAILABLE");
    expect(result.data.issues[0].message).toContain("Photos cannot be converted");
    expect(await readdir(f.tools.root)).not.toContain("downloads");
  });

  test("enforces image bytes and item limits, and rejects bytes disguised as an image", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response(png, { headers: { "content-type": "image/png" } }) });
    try {
      const f = await fixture([photo("one", server.url.href), photo("two", server.url.href)]);
      const limited = await f.run([
        "-e",
        `import {download} from './src/index.ts';console.log(JSON.stringify((await download(${JSON.stringify(source)}, {directory:${JSON.stringify(f.output)},maxBytes:10})).json))`,
      ]);
      expect(limited.data.issues[0].code).toBe("LIMIT_EXCEEDED");
      expect(limited.data.media.every((asset: { file: string | null }) => asset.file === null)).toBe(true);
      expect(await readdir(limited.data.directory)).toEqual(["metadata.json"]);
      const items = await f.run([
        "-e",
        `import {download} from './src/index.ts';try {await download(${JSON.stringify(source)}, {directory:${JSON.stringify(f.output)},maxItems:1})} catch(error) {console.log(JSON.stringify(error.issue))}`,
      ]);
      expect(items.data.code).toBe("LIMIT_EXCEEDED");
      server.reload({ fetch: () => new Response("not an image", { headers: { "content-type": "image/png" } }) });
      const corrupt = await f.run(["src/bin.ts", "download", source, "--output", f.output, "--json"]);
      expect(corrupt.data.issues[0].code).toBe("VERIFICATION_FAILED");
      expect(corrupt.data.media[0].file).toBeNull();
    } finally {
      server.stop(true);
    }
  });

  test("API cancellation interrupts a stalled HTTP body and retains completed files", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: (request) =>
        new URL(request.url).pathname === "/ok"
          ? new Response(png, { headers: { "content-type": "image/png" } })
          : new Response(new ReadableStream({ start() {} }), { headers: { "content-type": "image/png" } }),
    });
    try {
      const f = await fixture([
        photo("one", new URL("/ok", server.url).href),
        photo("two", new URL("/stall", server.url).href),
      ]);
      const result = await f.run([
        "-e",
        `import {download} from './src/index.ts'; const controller = new AbortController(); const timer=setTimeout(()=>controller.abort(),1000); try {console.log(JSON.stringify((await download(${JSON.stringify(source)}, {directory:${JSON.stringify(f.output)},signal:controller.signal})).json))} finally {clearTimeout(timer)}`,
      ]);
      expect(result.data.media[0].file).toBeString();
      expect(result.data.media[1].file).toBeNull();
      expect(result.data.issues[0].code).toBe("DOWNLOAD_CANCELLED");
      expect(await readdir(result.data.directory)).toHaveLength(2);
    } finally {
      server.stop(true);
    }
  });
  test("invalid limits fail before loading or creating media", async () => {
    const f = await fixture([]);
    for (const options of [
      { maxBytes: 0 },
      { maxDuration: -1 },
      { maxItems: 1.5 },
      { resolution: 0 },
      { resolution: 720.5 },
      { timeoutMs: 2147483648 },
      { format: "webm" },
    ]) {
      const result = await f.run([
        "-e",
        `import {download} from './src/index.ts';try { await download(${JSON.stringify(source)},${JSON.stringify(options)}); } catch(error) {console.log(JSON.stringify(error.issue));}`,
      ]);
      expect(result.data.code).toBe("INVALID_OPTIONS");
    }
    expect(await readdir(f.tools.root)).not.toContain("calls");
  });
});

describe("share links", () => {
  test.each([
    [
      "https://www.instagram.com/share/reel/_gdkGEJBn",
      "https://www.instagram.com/reel/DJvkjAlvNc8/?igsh=QkFfQVp3Q3ZnTw%3D%3D",
    ],
    ["https://www.instagram.com/share/_a7bsO89b", "https://www.instagram.com/p/DEff-OiJg6-/?igsh=QkFKVzVET2lpbw%3D%3D"],
    [
      "https://www.reddit.com/r/Volumeeating/s/rbpk7NYWv0",
      "https://www.reddit.com/r/Volumeeating/comments/10b6ze7/crispy_oilfree_eggplant_with_greek_yogurt_herb/?share_id=_6QLCJ8K87qiXrkd-MkbN&utm_source=share#top",
    ],
  ])("follows %s to the post it names", async (link, location) => {
    // The query and fragment can identify who shared the post, so they are neither used nor recorded.
    const post = location.replace(/[?#].*$/, "");
    const server = Bun.serve({ port: 0, fetch: () => new Response(png, { headers: { "Content-Type": "image/png" } }) });
    try {
      const f = await fixture([{ ...photo("one", server.url.href), outform_image: true }]);
      const shares = join(f.tools.root, "share-calls");
      const result = await f.run(["src/bin.ts", "download", link, "--output", f.output, "--json"], {
        OUTFORM_TEST_SHARES: JSON.stringify({ [link]: location }),
        OUTFORM_TEST_SHARE_CALLS: shares,
      });
      expect(result.exit).toBe(0);
      expect(result.data.source).toBe(post);
      expect(JSON.parse(await readFile(join(result.data.directory, "metadata.json"), "utf8")).source).toBe(post);
      expect(result.stderr).toContain("Opening share link...");
      expect(await readFile(f.calls, "utf8")).toContain(`-- ${post}\n`);
      // One request, for the share link with browser navigation headers (Instagram serves an error page to others);
      // the post's own page is never requested.
      const requests = (await readFile(shares, "utf8")).trim().split("\n");
      expect(requests).toHaveLength(1);
      expect(requests[0]).toStartWith(`${link} `);
      expect(requests[0]).toContain('"Sec-Fetch-Mode":"navigate"');
    } finally {
      server.stop(true);
    }
  });

  test("hands a TikTok short link to yt-dlp unchanged, as vm.tiktok.com links are", async () => {
    const f = await fixture([]);
    const link = "https://www.tiktok.com/t/ZTRC5xgJp/";
    const shares = join(f.tools.root, "share-calls");
    const result = await f.run(["src/bin.ts", "download", link, "--json"], { OUTFORM_TEST_SHARE_CALLS: shares });
    expect(result.stderr).not.toContain("Opening share link");
    expect(await Bun.file(shares).exists()).toBe(false);
    expect(await readFile(f.calls, "utf8")).toContain(`-- ${link}\n`);
  });

  test.each([
    ["https://www.instagram.com/share/reel/expired", "https://www.instagram.com/share/reel/expired"],
    ["https://www.instagram.com/share/x1", "https://www.instagram.com/accounts/login/?next=%2Fshare%2Fx1"],
    // A post, but on another platform than the share link's own.
    ["https://www.instagram.com/share/x2", "https://x.com/creator/status/123"],
  ])("refuses %s when it leads to %s instead of a post", async (link, final) => {
    const f = await fixture([]);
    const result = await f.run(["src/bin.ts", "download", link, "--json"], {
      OUTFORM_TEST_SHARES: JSON.stringify({ [link]: final }),
    });
    expect(result.exit).toBe(1);
    expect(result.data.issues[0].code).toBe("MEDIA_UNAVAILABLE");
    const reached = final.replace(/[?#].*$/, "");
    expect(result.data.issues[0].message).toContain(
      `The share link led to ${reached}, not to a post outform can save.`,
    );
    expect(await Bun.file(f.calls).exists()).toBe(false);
  });

  test.each([
    ["https://www.instagram.com/stories/natgeo/3512345678901234567/", "Instagram stories need a login"],
    ["https://www.facebook.com/share/p/C3DxyLM3Bf8R8a3u/", "Facebook post share links open only after logging in"],
  ])("refuses %s without a request because it needs a login", async (link, message) => {
    const f = await fixture([]);
    const shares = join(f.tools.root, "share-calls");
    const result = await f.run(["src/bin.ts", "download", link, "--json"], { OUTFORM_TEST_SHARE_CALLS: shares });
    expect(result.exit).toBe(1);
    expect(result.data.issues[0].code).toBe("LOGIN_REQUIRED");
    expect(result.data.issues[0].message).toContain(message);
    expect(await Bun.file(shares).exists()).toBe(false);
    expect(await Bun.file(f.calls).exists()).toBe(false);
  });

  test("a share link that leads to an Instagram story gets the story message", async () => {
    const f = await fixture([]);
    const link = "https://www.instagram.com/share/s1";
    const result = await f.run(["src/bin.ts", "download", link, "--json"], {
      OUTFORM_TEST_SHARES: JSON.stringify({ [link]: "https://www.instagram.com/stories/natgeo/3512345678901234567/" }),
    });
    expect(result.data.issues[0].code).toBe("LOGIN_REQUIRED");
    expect(result.data.issues[0].message).toContain("Instagram stories need a login");
  });
});

describe("download progress", () => {
  test("turns yt-dlp progress into stderr percent lines, timed by a controlled clock", async () => {
    const f = await fixture(
      [
        {
          id: "video",
          formats: [{ url: "https://cdn.example/video.m3u8", protocol: "m3u8_native", vcodec: "h264", acodec: "aac" }],
        },
      ],
      true,
    );
    const result = await f.run(["src/bin.ts", "download", source, "--output", f.output, "--json"], {
      OUTFORM_TEST_PROGRESS: "1",
      OUTFORM_TEST_CLOCK: "1",
    });
    expect(result.data.type).toBe("media");
    const lines = result.stderr.split("\n").filter((line) => line.startsWith("  → Downloading video 1/1..."));
    expect(lines).toEqual([
      "  → Downloading video 1/1...",
      "  → Downloading video 1/1... 10%",
      "  → Downloading video 1/1... 50%",
      "  → Downloading video 1/1... 80%",
    ]);
    expect(result.stdout).not.toContain("outform-progress");
    expect(await readFile(f.calls, "utf8")).toContain(
      "--newline --progress-template download:[outform-progress] %(progress.status)s",
    );
  });

  test("reports direct HTTP downloads whose length is known", async () => {
    // Bun.serve sends streamed bodies chunked; node:http keeps Content-Length.
    const server = createServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "image/png", "Content-Length": png.length });
      response.end(png);
    });
    await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
    try {
      const { port } = server.address() as AddressInfo;
      const f = await fixture([photo("one", `http://127.0.0.1:${port}/photo.png`)]);
      const result = await f.run(["src/bin.ts", "download", source, "--output", f.output, "--json"], {
        OUTFORM_TEST_CLOCK: "1",
      });
      expect(result.exit).toBe(0);
      expect(result.stderr).toContain("\n  → Downloading image 1/1... 100%\n");
      expect(await readFile(result.data.media[0].file)).toEqual(png);
    } finally {
      server.close();
    }
  });
});

describe("video size", () => {
  const video = [
    {
      id: "video",
      formats: [{ url: "https://cdn.example/video.m3u8", protocol: "m3u8_native", vcodec: "h264", acodec: "aac" }],
    },
  ];
  test.each([
    [[], "-S res:1080,vcodec:h264,channels:2,acodec:aac "],
    [["--resolution", "720"], "-S res:720,vcodec:h264,channels:2,acodec:aac "],
    [["--resolution", "2160"], "-S res:2160,vcodec:h264,channels:2,acodec:aac "],
    [["--format", "original"], null],
    [["--format", "original", "--resolution", "2160"], "-S res:2160 "],
  ])("download %j asks yt-dlp for %s", async (flags, sort) => {
    const f = await fixture(video, true);
    await f.run(["src/bin.ts", "download", source, ...flags, "--output", f.output, "--json"]);
    const call = (await readFile(f.calls, "utf8")).split("\n").find((line) => line.includes("--load-info-json"));
    if (sort) expect(call).toContain(sort);
    else expect(call).not.toContain("-S ");
  });

  test("an original video saved under a resolution limit reports the saved file's size", async () => {
    // Its own stand-ins: details for a 1080p video without --load-info-json, otherwise a small MP4; FFprobe reports
    // the saved file as 640x360.
    const tools = await createManagedTools(["yt-dlp", "ffmpeg", "ffprobe"], {
      "yt-dlp": `#!/bin/sh
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) shift; output="$1" ;;
    --load-info-json) info=1 ;;
  esac
  shift
done
if [ -z "$info" ]; then exec /bin/cat "$OUTFORM_TEST_METADATA"; fi
/bin/cp "$OUTFORM_TEST_CLIP" "$(/usr/bin/dirname "$output")/media.mp4"
`,
      ffprobe: `#!/bin/sh\n/bin/cat "$OUTFORM_TEST_PROBE"\n`,
    });
    roots.push(tools.root);
    const [metadata, probe, clip] = ["source.json", "probe.json", "clip.mp4"].map((name) => join(tools.root, name));
    const format = { url: "https://cdn.example/video.mp4", protocol: "https", vcodec: "h264", acodec: "aac" };
    await writeFile(
      metadata,
      JSON.stringify({
        id: "post",
        title: "A video",
        entries: [{ id: "one", width: 1920, height: 1080, formats: [format] }],
      }),
    );
    await writeFile(
      probe,
      JSON.stringify({
        streams: [
          { index: 0, codec_type: "video", codec_name: "h264", width: 640, height: 360, duration: "2.0" },
          { index: 1, codec_type: "audio", codec_name: "aac", duration: "2.0" },
        ],
        format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "2.0" },
      }),
    );
    await writeFile(clip, Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(32)]));
    const directory = join(tools.root, "downloads");
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { download } from './src/index.ts'; console.log(JSON.stringify((await download(${JSON.stringify(source)}, { directory: ${JSON.stringify(directory)}, format: "original", resolution: 360 })).json));`,
      ],
      {
        env: {
          ...process.env,
          ...tools.env,
          OUTFORM_TEST_METADATA: metadata,
          OUTFORM_TEST_PROBE: probe,
          OUTFORM_TEST_CLIP: clip,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(await child.exited, stderr).toBe(0);
    const [item] = JSON.parse(stdout).media;
    expect(item.file).toBeString();
    expect(item).toMatchObject({ kind: "video", width: 640, height: 360 });
  });

  test("API resolution sets the same cap", async () => {
    const f = await fixture(video, true);
    const result = await f.run([
      "-e",
      `import {download} from './src/index.ts'; console.log(JSON.stringify((await download(${JSON.stringify(source)}, {directory: ${JSON.stringify(f.output)}, resolution: 480})).json));`,
    ]);
    expect(result.data.issues[0].code).toBe("DOWNLOAD_FAILED");
    expect(await readFile(f.calls, "utf8")).toContain("-S res:480,vcodec:h264,channels:2,acodec:aac ");
  });
});

describe("caller-provided FFmpeg", () => {
  const segmented = [
    {
      id: "video",
      formats: [{ url: "https://cdn.example/video.m3u8", protocol: "m3u8_native", vcodec: "h264", acodec: "aac" }],
    },
  ];
  // Like a build with x264 but without LAME or zimg, failing as FFmpeg 9 does (measured with real builds).
  const limitedFfmpeg = `#!/bin/sh
case "$*" in
  *zscale*) echo "[AVFilterGraph @ 0x7abec1c200] No such filter: 'zscale'" >&2; exit 8 ;;
  *libmp3lame*) echo "[aost#0:0 @ 0x78d2820000] Unknown encoder 'libmp3lame'" >&2; exit 8 ;;
  *) echo "unexpected ffmpeg run: $*" >&2; exit 1 ;;
esac
`;
  async function providedTools(root: string, probe: unknown) {
    const tools = {
      OUTFORM_FFMPEG: join(root, "app", "bin", "ffmpeg"),
      OUTFORM_FFPROBE: join(root, "app", "bin", "ffprobe"),
    };
    await mkdir(dirname(tools.OUTFORM_FFMPEG), { recursive: true });
    await writeFile(tools.OUTFORM_FFMPEG, limitedFfmpeg, { mode: 0o755 });
    await writeFile(join(root, "probe.json"), JSON.stringify(probe));
    await writeFile(tools.OUTFORM_FFPROBE, `#!/bin/sh\n/bin/cat ${JSON.stringify(join(root, "probe.json"))}\n`, {
      mode: 0o755,
    });
    return tools;
  }
  const mp4 = (video: Record<string, unknown>) => ({
    streams: [
      { index: 0, codec_type: "video", width: 64, height: 64, duration: "2.0", ...video },
      { index: 1, codec_type: "audio", codec_name: "aac", duration: "2.0" },
    ],
    format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "2.0" },
  });

  test("replaces managed FFmpeg everywhere, including yt-dlp's --ffmpeg-location", async () => {
    const f = await fixture(segmented);
    const args = ["src/bin.ts", "download", source, "--output", f.output, "--json"];
    const managed = await f.run(args);
    expect(managed.data.issues[0]).toMatchObject({ code: "MISSING_DEPENDENCY", dependency: "ffmpeg" });
    const tools = await providedTools(f.tools.root, {});
    const provided = await f.run(args, tools);
    // Dependency checks pass; the fixture downloader then stops at a missing fragment.
    expect(provided.data.issues[0].code).toBe("DOWNLOAD_FAILED");
    expect(await readFile(f.calls, "utf8")).toContain(`--ffmpeg-location ${tools.OUTFORM_FFMPEG} `);
  });

  test.each([
    [{ OUTFORM_FFMPEG: "/opt/app/ffmpeg" }, "OUTFORM_FFMPEG is set without OUTFORM_FFPROBE"],
    [{ OUTFORM_FFPROBE: "/opt/app/ffprobe" }, "OUTFORM_FFPROBE is set without OUTFORM_FFMPEG"],
  ])("refuses %j before any request or output", async (variables, message) => {
    const f = await fixture(segmented);
    const shares = join(f.tools.root, "share-calls");
    for (const link of [source, "https://www.instagram.com/share/reel/_gdkGEJBn"]) {
      const result = await f.run(["src/bin.ts", "download", link, "--output", f.output, "--json"], {
        ...variables,
        OUTFORM_TEST_SHARE_CALLS: shares,
      });
      expect(result.exit).toBe(1);
      expect(result.data.issues[0].code).toBe("INVALID_OPTIONS");
      expect(result.data.issues[0].message).toContain(message);
    }
    // Neither the share link nor the post's details were requested.
    expect(await Bun.file(shares).exists()).toBe(false);
    expect(await Bun.file(f.calls).exists()).toBe(false);
    expect(await readdir(f.tools.root)).not.toContain("downloads");
  });

  test("names a provided path that is not executable", async () => {
    const f = await fixture(segmented);
    const missing = {
      OUTFORM_FFMPEG: join(f.tools.root, "none", "ffmpeg"),
      OUTFORM_FFPROBE: join(f.tools.root, "none", "ffprobe"),
    };
    const result = await f.run(["src/bin.ts", "download", source, "--output", f.output, "--json"], missing);
    expect(result.data.issues[0]).toMatchObject({ code: "MISSING_DEPENDENCY", dependency: "ffmpeg" });
    expect(result.data.issues[0].message).toBe(
      `OUTFORM_FFMPEG points to ${missing.OUTFORM_FFMPEG}, which is not an executable file.`,
    );
    expect(result.data.issues[0].setupCommand).toBeUndefined();
  });

  test("an MP3 export without libmp3lame fails with a structured issue naming the encoder", async () => {
    const f = await fixture([]);
    const tools = await providedTools(f.tools.root, mp4({ codec_name: "h264", pix_fmt: "yuv420p" }));
    const input = join(f.tools.root, "clip.mp4");
    await writeFile(input, Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(32)]));
    const result = await f.run(["src/bin.ts", "audio", input, "--output", f.output, "--json"], tools);
    expect(result.exit).toBe(1);
    expect(result.data.media[0].file).toBeNull();
    expect(result.data.issues[0]).toMatchObject({ code: "MISSING_DEPENDENCY", dependency: "libmp3lame" });
    expect(result.data.issues[0].message).toContain(
      `This FFmpeg (${tools.OUTFORM_FFMPEG}) has no libmp3lame encoder, which MP3 export needs.`,
    );
  });

  test("HDR tone-mapping without zscale fails by name while compatible MP4 export keeps working", async () => {
    const f = await fixture([]);
    const input = join(f.tools.root, "clip.mp4");
    await writeFile(input, Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(32)]));
    const convert = (probe: unknown) =>
      providedTools(f.tools.root, probe).then((tools) =>
        f.run(
          [
            "-e",
            `import {convertMediaVideo} from './src/extractors/media/files.ts'; try { const r = await convertMediaVideo(${JSON.stringify(input)}, ${JSON.stringify(f.tools.root)}, 'fixture', {}, AbortSignal.timeout(5000), {}); console.log(JSON.stringify({contentType: r.artifact.contentType, file: r.file})); } catch (error) { console.log(JSON.stringify({issue: error.issue})); }`,
          ],
          tools,
        ),
      );
    const hdr = await convert(mp4({ codec_name: "hevc", pix_fmt: "yuv420p10le", color_transfer: "smpte2084" }));
    expect(hdr.data.issue).toMatchObject({ code: "MISSING_DEPENDENCY", dependency: "zscale" });
    expect(hdr.data.issue.message).toContain("has no zscale filter, which HDR-to-SDR tone-mapping needs");
    const sdr = await convert(mp4({ codec_name: "h264", pix_fmt: "yuv420p" }));
    expect(sdr.data).toEqual({ contentType: "video/mp4", file: input });
  });
});
