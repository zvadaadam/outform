import { describe, expect, test } from "bun:test";
import {
  detectUrlType,
  extractYouTubeId,
  extractDomain,
  isValidUrl,
  loginOnlyLink,
  mediaPlatform,
  shareLinkPlatform,
} from "../../src/utils/url";

describe("YouTube links whose v= is not the first parameter", () => {
  test.each([
    "https://www.youtube.com/watch?app=desktop&v=aqz-KE-bpKQ",
    "https://m.youtube.com/watch?app=desktop&v=aqz-KE-bpKQ",
    "https://www.youtube.com/watch?list=PLrAXtmErZgOeiKm4sgNOknGvNjby9efdf&v=aqz-KE-bpKQ&index=2",
    "https://www.youtube.com/watch?feature=shared&v=aqz-KE-bpKQ",
  ])("reads v from the query of %s", (url) => {
    expect(extractYouTubeId(url)).toBe("aqz-KE-bpKQ");
    expect(mediaPlatform(url)).toBe("youtube");
    expect(detectUrlType(url)).toBe("youtube");
  });

  test.each([
    "https://www.youtube.com/watch?list=PLrAXtmErZgOeiKm4sgNOknGvNjby9efdf",
    "https://www.youtube.com/watch?v=too-short",
    "https://www.youtube.com.example.org/watch?v=aqz-KE-bpKQ",
    "https://example.com/watch?v=aqz-KE-bpKQ",
  ])("finds no video in %s", (url) => expect(extractYouTubeId(url)).toBeNull());
});

describe("share links", () => {
  test.each([
    ["https://www.instagram.com/share/_a7bsO89b", "instagram"],
    ["https://www.instagram.com/share/reel/_gdkGEJBn/", "instagram"],
    ["https://www.reddit.com/r/Volumeeating/s/rbpk7NYWv0", "reddit"],
  ])("%s is a %s share link to follow", (url, platform) => {
    expect(shareLinkPlatform(url)).toBe(platform as never);
    expect(mediaPlatform(url)).toBe(platform as never);
  });

  test("TikTok short links go to yt-dlp like vm.tiktok.com links", () => {
    for (const url of ["https://www.tiktok.com/t/ZTRC5xgJp/", "https://vm.tiktok.com/ZTR45GpSF/"]) {
      expect(shareLinkPlatform(url)).toBeNull();
      expect(mediaPlatform(url)).toBe("tiktok");
    }
  });

  test.each([
    ["https://www.instagram.com/stories/natgeo/3512345678901234567/", "Instagram stories need a login"],
    ["https://www.facebook.com/share/p/C3DxyLM3Bf8R8a3u/", "Facebook post share links open only after logging in"],
  ])("%s is refused with the login it needs", (url, message) => {
    expect(loginOnlyLink(url)).toContain(message);
    expect(mediaPlatform(url)).toBeNull();
  });
});

describe("detectUrlType", () => {
  test("detects standard YouTube URLs", () => {
    expect(detectUrlType("https://www.youtube.com/watch?v=dQw4w9WgXcQ")).toBe("youtube");
    expect(detectUrlType("https://youtube.com/watch?v=dQw4w9WgXcQ")).toBe("youtube");
  });

  test("detects short YouTube URLs", () => {
    expect(detectUrlType("https://youtu.be/dQw4w9WgXcQ")).toBe("youtube");
  });

  test("detects YouTube embed URLs", () => {
    expect(detectUrlType("https://www.youtube.com/embed/dQw4w9WgXcQ")).toBe("youtube");
  });

  test("detects YouTube shorts URLs", () => {
    expect(detectUrlType("https://www.youtube.com/shorts/dQw4w9WgXcQ")).toBe("youtube");
  });

  test("detects mobile YouTube URLs (m.youtube.com)", () => {
    expect(detectUrlType("https://m.youtube.com/watch?v=dQw4w9WgXcQ")).toBe("youtube");
  });

  test("detects YouTube Music URLs (music.youtube.com)", () => {
    expect(detectUrlType("https://music.youtube.com/watch?v=dQw4w9WgXcQ")).toBe("youtube");
  });

  test("detects YouTube live URLs", () => {
    expect(detectUrlType("https://www.youtube.com/live/dQw4w9WgXcQ")).toBe("youtube");
  });

  test("detects PDF URLs", () => {
    expect(detectUrlType("https://arxiv.org/pdf/2301.00001.pdf")).toBe("pdf");
    expect(detectUrlType("https://example.com/doc.pdf?v=2")).toBe("pdf");
  });

  test("detects web URLs", () => {
    expect(detectUrlType("https://paulgraham.com/superlinear.html")).toBe("web");
    expect(detectUrlType("https://example.com")).toBe("web");
  });
});

describe("extractYouTubeId", () => {
  test("extracts from standard URL", () => {
    expect(extractYouTubeId("https://www.youtube.com/watch?v=dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");
  });

  test("extracts from short URL", () => {
    expect(extractYouTubeId("https://youtu.be/dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");
  });

  test("extracts from embed URL", () => {
    expect(extractYouTubeId("https://www.youtube.com/embed/dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");
  });

  test("extracts from mobile URL (m.youtube.com)", () => {
    expect(extractYouTubeId("https://m.youtube.com/watch?v=dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");
  });

  test("extracts from music URL (music.youtube.com)", () => {
    expect(extractYouTubeId("https://music.youtube.com/watch?v=dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");
  });

  test("extracts from live URL", () => {
    expect(extractYouTubeId("https://www.youtube.com/live/dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");
  });

  test("returns null for non-YouTube URL", () => {
    expect(extractYouTubeId("https://example.com")).toBeNull();
  });
});

describe("extractDomain", () => {
  test("extracts domain without www", () => {
    expect(extractDomain("https://www.example.com/page")).toBe("example.com");
  });

  test("extracts domain from simple URL", () => {
    expect(extractDomain("https://paulgraham.com/superlinear.html")).toBe("paulgraham.com");
  });

  test("returns unknown for invalid URL", () => {
    expect(extractDomain("not a url")).toBe("unknown");
  });
});

describe("isValidUrl", () => {
  test("accepts valid URLs", () => {
    expect(isValidUrl("https://example.com")).toBe(true);
    expect(isValidUrl("http://localhost:3000")).toBe(true);
  });

  test("rejects invalid URLs", () => {
    expect(isValidUrl("not a url")).toBe(false);
    expect(isValidUrl("")).toBe(false);
  });
});

describe("social post routing", () => {
  test.each([
    "https://www.facebook.com/share/r/Example123/?mibextid=example",
    "https://m.facebook.com/share/r/Example123/",
    "https://facebook.com/share/v/Example123",
  ])("recognizes Facebook video share links: %s", (url) => {
    expect(mediaPlatform(url)).toBe("facebook");
    expect(detectUrlType(url)).toBe("media");
  });

  test.each(["www.reddit.com", "old.reddit.com", "reddit.com"])(
    "keeps %s posts readable while allowing explicit downloads",
    (host) => {
      const url = `https://${host}/r/test/comments/abc/title/`;
      expect(detectUrlType(url)).toBe("web");
      expect(mediaPlatform(url)).toBe("reddit");
    },
  );

  test.each([
    "https://www.instagram.com/reel/DfAZMAjseOQ/?tracking=1",
    "https://www.instagram.com/creator/p/abc/",
    "https://x.com/creator/status/123",
    "https://twitter.com/i/web/status/123",
    "https://www.tiktok.com/@creator/photo/123",
    "https://vm.tiktok.com/abc/",
    "https://jp.pinterest.com/pin/123/",
    "https://www.pinterest.co.uk/pin/title--123/",
    "https://pin.it/abc",
    "https://www.facebook.com/video.php?v=123",
    "https://www.facebook.com/creator/videos/123/",
    "https://vimeo.com/123",
  ])("routes %s to media", (url) => expect(detectUrlType(url)).toBe("media"));

  test.each([
    "https://www.instagram.com/creator/",
    "https://x.com/creator",
    "https://pinterest.com/creator/board/",
    "https://instagram.com.example.org/p/abc/",
    "https://fakepinterest.com/pin/123/",
    "https://example.com/?url=https://instagram.com/p/abc/",
    "https://facebook.com.example.org/share/r/Example123/",
    "https://www.facebook.com/share/r/",
    "https://www.facebook.com/share/r/Example123/extra",
    "https://www.facebook.com/share/p/Example123/",
    "https://www.facebook.com/creator/",
  ])("does not treat %s as a supported post", (url) => expect(detectUrlType(url)).toBe("web"));
});
