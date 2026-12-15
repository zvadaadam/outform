<img src="assets/logo.svg" alt="Outform logo" width="64" height="64">

# outform

`outform` is curl for AI-ready content.

Give it a URL or local file path and it returns clean Markdown, text, or JSON for humans, scripts, and coding agents. It detects web pages, PDFs, text, Markdown, YouTube videos, and supported social posts automatically.

## Installation

```bash
npm install -g outform && outform install
```

Setup prepares video extraction and downloads an English speech model (148 MB). Web pages, PDFs, local text files, Are.na and Spotify metadata, Are.na images, and Spotify track previews need no setup. You can also download media from Are.na and Spotify without setup using `--format original`.

Requires Node 20 (20.16+) or Node 22.3+. macOS video setup also needs [Homebrew](https://brew.sh). Linux setup may ask you to install system runtimes. See [platform requirements](#advanced-setup) or use a [standalone binary](#standalone-binary) without Node.

If something is missing, run `outform doctor`. Rerun `outform install` to repair setup.

## Quick start

Read a web page, video, or local file. Replace values in angle brackets with your own IDs.

```bash
outform 'https://paulgraham.com/superlinear.html'
outform 'https://www.youtube.com/watch?v=<video-id>'
outform ./report.pdf
```

Save the result:

```bash
outform --output article.md 'https://paulgraham.com/superlinear.html'
```

Choose JSON or plain text instead of Markdown:

```bash
outform --json ./notes.md
outform --text ./notes.md
```

YouTube videos include title, description, channel, thumbnail URL, upload date, and a timestamped transcript. Source chapters are included when available. [Optional AI chapters](#optional-chapters) can fill in missing topic navigation.

## Options

```text
--audio                  Save audio only as MP3 (download command)
--preview                Save a Spotify track's public audio preview (download command)
--json                   Output structured JSON
--text                   Output plain text
--chapters               Generate missing YouTube chapters with short descriptions
--output <path>          Result file; with download, parent directory for media
--lang <code>            Caption language for YouTube (default: en)
--provider <name>        Chapter provider for --chapters (claude|codex|none)
--format <format>        Extraction: md|txt|json; download: mp4|mp3|original
--resolution <height>    Preferred maximum on the shorter side (default 1080)
--max-items <count>      Refuse a download with more media items than this
--check                  Alias for human-readable doctor output
--version                Show version
--help                   Show help
```

Compatibility aliases retained for older scripts:

```text
--raw                    Alias for default source-only output
--stdout                 Alias for default stdout output
```

## Output contract

By default, `outform` behaves like curl for content:

- input: a URL or file path as an argument or on stdin
- output: AI-ready Markdown on stdout
- logs: progress and status on stderr
- AI: off by default; opt in to missing YouTube chapters with `--chapters`

That means it composes cleanly with shell tools:

```bash
outform 'https://paulgraham.com/superlinear.html' > article.md
outform --json 'https://example.com/article' | jq .
printf '%s\n' 'https://example.com?a=1&b=2' | outform
```

When YouTube has no usable captions, Outform tries local Whisper transcription. If a caption request fails, Outform keeps the metadata and source chapters and reports the failure in `issues`. For `RATE_LIMITED`, wait before retrying. Outform skips the extra audio request in this case.

The default speech model is English-only; `--lang` selects captions, not a different transcription model. Ad-library extraction is not supported.

## Social posts and downloads

This command reads the caption, author, date, and ordered media links from a public post.

```bash
outform --json 'https://www.instagram.com/reel/<shortcode>/'
```

Save the media files and a `metadata.json` manifest. Add `--audio` for sound only; use `--json` or `--text` for the report:

```bash
outform download 'https://www.instagram.com/reel/<shortcode>/'
outform download 'https://www.instagram.com/p/<shortcode>/' --output ./media --json
outform download 'https://www.are.na/block/<block-id>'
outform download 'https://www.are.na/<owner>/<channel>' --max-items 50
outform download 'https://x.com/<account>/status/<post-id>'
```

Each download creates a unique post folder under `./outform-downloads` (or `--output <directory>`), with numbered files in source order. Existing downloads are preserved. Videos retain their available audio; photo posts save the largest accessible source images. TikTok photo posts include the slides and a separate soundtrack when available. Videos default to MP4 (H.264 video and AAC audio); standalone audio defaults to MP3. Images keep their source format. Use `--format original` to preserve source containers such as MKV or WebM. A post may contain up to 50 media items; images are limited to 50 MB each.

Public Instagram Reels, image posts and carousels, X/Twitter videos and photo carousels, TikTok videos and photo posts, Pinterest videos/images/story pages, and Facebook and Vimeo videos are supported. Share links that only redirect to a post (Instagram `instagram.com/share/…` and `/share/reel/…`, Reddit `reddit.com/r/<community>/s/…`) are followed to the post first, through public addresses only; a link that leads elsewhere, for example after it expires, is refused with the address it reached. Facebook `/share/p/…` post links and Instagram stories need a login, so `outform download` refuses them with `LOGIN_REQUIRED`. YouTube links work wherever `v=` sits in the query, such as `watch?app=desktop&v=…` or `watch?list=…&v=…`. Reddit posts retain ordinary web extraction so text discussions remain readable; use `outform download <reddit-post-url>` explicitly for media. Reddit can block anonymous access. Private, removed, restricted, or rate-limited posts may fail on any platform. Outform does not connect accounts, read browser cookies, or use your yt-dlp configuration.

For X/Twitter, pass the post URL to save the full carousel in order. Photo posts need no setup. Outform requests each original photo first and falls back to the version shown in the post if necessary. Mixed carousels keep videos in their slide positions. The manifest includes the caption, author, date and each file's source URL. Use `--audio` to save a video's sound as MP3. Public MP4s can supply the audio directly with FFmpeg and FFprobe. Video-only downloads and streaming sources use yt-dlp. A photo-only carousel has no audio.

Use an individual public Are.na block URL to save an image, animated GIF, or supported audio or video attachment. Use `--format original` to keep an attachment's format without installing media tools. The manifest includes the block's title, description, uploader, date, and `linkedUrl` when the block credits another page. For link blocks, Outform saves the image stored on Are.na and leaves the linked page unopened.

### Are.na channels

Pass a publicly readable `are.na/<owner>/<channel>` URL to save the channel's files in display order. Outform reads all pages and keeps original formats by default. You can use `--format mp4` for standard MP4/MP3 exports or `--audio` for sound only. To preview the index without saving files, run `outform '<channel-url>' --json`.

The `channelItems` array in `metadata.json` records each public entry's position, title, text, author, date and source links. Its `mediaIndex` points to the matching `media[].index`. Repeated file URLs are fetched once and identical downloads share one saved file. Text, embeds, nested channels and unsupported attachments stay in the index with a null media index. Outform leaves linked pages and nested channels unopened.

Channels can exceed the 50-item post limit. Use `--max-items 50` (JS and MCP `maxItems`) to reject a larger download before any files are saved. The limit counts selected media URLs before checking downloaded bytes for duplicates. The 50 MB image limit and 15-minute default timeout still apply.

### Download results

Social output contains publisher text and media metadata, without OCR, speech transcription, or AI chapters. Regular extraction returns links without saving media; CDN links can expire. Use `download` to keep files. Missing items and failed downloads appear in `issues`; successful files remain available. Downloads exit nonzero whenever `issues` is nonempty, even if every file was saved but metadata is incomplete (for example, a missing Spotify description). JSON and the manifest preserve those partial results. `inspect()` checks local extraction tools, not whether the remote post is accessible.

Failure messages distinguish explicit private/age/location restrictions (`MEDIA_RESTRICTED`), missing or removed media (`MEDIA_NOT_FOUND`), login requirements (`LOGIN_REQUIRED`), rate limits (`RATE_LIMITED`), and protected streams (`MEDIA_PROTECTED`). A generic access denial does not prove a post is private. If the cause is unknown, retry later. If the failure persists, report the command and error with the source URL removed. A rate limit stops further downloads. Partial downloads print the saved-file count and folder on stderr; the manifest keeps each available file and its issues.

### Spotify

Spotify episode and track URLs return the available title, description, publisher or artist, date, and cover image. For a song, use `--preview` to save the clip Spotify publishes. For a podcast, use `--format original` to save the episode from its public publisher URL.

```bash
outform download 'https://open.spotify.com/track/<track-id>' --preview
outform download 'https://open.spotify.com/episode/<episode-id>' --format original --output ./podcasts
```

Track previews keep their source format by default and need no setup or account. Each clip has `-preview` in its filename and `preview: true` on its media item in JSON. Its duration is measured when FFprobe is available. Full songs are available through Spotify playback. A regular track download explains whether a preview is available and how to request it. In the JS API, use `download(trackUrl, { preview: true })`.

Episodes require a public original. If the track has no preview or the episode has no public original, extraction still returns metadata and a download fails before creating a folder. Podcast audio streams to disk with a 15-minute timeout and no default size or duration limit. Spotify metadata and original-format downloads need no setup. MP3 export requires `outform install ffmpeg`. Spotify support covers individual items and excludes transcripts and generated chapters.

For other social downloads, `outform install youtube ffmpeg` prepares the shared downloader and media tools without the Whisper model. The `youtube` target also installs Deno for YouTube. YouTube URLs work with `download` too; ordinary YouTube extraction continues to return transcripts.

## Content and responsibility

Outform fetches only what a site gives a visitor who is not signed in. It sends no account, password or cookies from your browser, so anything that needs a login or a purchase, such as a private post or members-only media, is out of reach. Spotify music downloads are limited to public previews. Copy-protected (DRM) streams require playback in the provider's player.

What you read or save still belongs to whoever made it or holds its rights; having a copy does not change that. You are responsible for what you download and for how you use and share it. That Outform can save something does not mean a particular use is allowed.

Downloads are saved on your own computer and nowhere else.

## Export formats

| Choice              | Saved files                            |
| ------------------- | -------------------------------------- |
| Default             | MP4 videos, MP3 audio, original images |
| `--audio`           | MP3 audio only; photos omitted         |
| `--format original` | Source formats; no re-encoding         |

Outform prefers H.264 video with stereo AAC audio, up to 1080p by default; 0.4.0 and earlier took the best available resolution. The limit applies to the shorter side of the frame, so a 1080×1920 portrait reel still comes at full size, while a 4K landscape video comes as 1920×1080. Use `--resolution <height>` (API `resolution`) to change it, for example `--resolution 2160` or `--resolution 720`; when no source is that small, the smallest available above the limit is used. `--format original` takes the best available resolution unless `--resolution` is given. Compatible MP4 files are kept byte-for-byte; compatible streams in another container are repackaged without encoding. Other video tracks are encoded as H.264/yuv420p, and incompatible audio tracks as AAC. HDR video is tone-mapped to SDR for playback compatibility; original mode preserves HDR. Silent videos remain silent. Encoding takes extra time and may slightly change quality; it does not improve the source. `--format original` preserves source formats and avoids encoding. MP4/MP3 exports require FFmpeg and FFprobe; image-only posts do not. Apps that ship their own FFmpeg can [provide it](#your-own-ffmpeg).

[Are.na channels](#arena-channels) and Spotify track previews keep original formats by default.

`--json` and `--text` change only the report. Advanced format overrides remain available: `--format mp4` explicitly selects the default, and `--format mp3` is equivalent to `--audio`. Existing `--format md|txt|json` report options still work with downloads and use the default media export. Use `outform download --help` for focused usage.

Request just the audio explicitly:

```bash
outform install youtube ffmpeg
outform download 'https://www.youtube.com/watch?v=<video-id>' --audio --output ./audio --json
```

For a video or audio file already on your computer, conversion needs only FFmpeg:

```bash
outform install ffmpeg
outform audio ./video.mp4 --output ./audio --json
```

Both audio paths produce MP3, fully decode it, and compute its SHA-256 before exposing the saved file. Existing MP3 bytes are preserved; other formats are encoded at 192 kbps. The original local file is preserved. Audio-only source streams are preferred when available; otherwise audio is extracted from a combined stream. Increasing the bitrate does not improve source quality. No Whisper, AI provider, account connection, or cloud upload is involved.

Photo items are excluded in audio mode; photo-only posts fail clearly. Silent or corrupt videos report an issue, while successful items remain available. Original item indexes are preserved. MP3 exports have `kind: "audio"`. Repackaged or converted items have `url: null`; `sourceMedia` retains the original item's media metadata. Saved video dimensions and duration describe the exported file. `artifact.inputSha256` identifies the actual acquired input used for conversion. Conversion results use `platform: "local"` for an existing file.

Saved items include `artifact` with `bytes`, `sha256`, `contentType`, `width`, `height`, `duration`, `hasAudio`, and `verification`. The verification value states what was checked: `decode` for converted MP3s, `probe` for MP4 exports and other audio/video when managed FFprobe is installed, `signature` for recognized image headers, or `transport` for direct audio and video downloads without FFprobe. Unknown properties remain null (unknown MIME is `application/octet-stream`). A checksum or probe alone does not establish that the entire file decodes. Images receive header checks, not full decoding.

Ctrl-C cancels download/conversion, stops native child processes and removes staging files. Completed files and their manifest remain; the CLI exits 130 (143 for SIGTERM). The JS API accepts `signal`, `timeoutMs` (default 15 minutes for the complete operation), `resolution` (download only; same as `--resolution`), `maxBytes` (per acquired input/output), `maxDuration` (seconds per item), `maxItems`, and `verification: "decode"` for full audio/video decoding. Encoder padding may add up to 0.25 seconds to a converted file's duration bound. There is no default duration or byte cap for audio/video; existing image/item limits still apply. Limits stop remaining work with `LIMIT_EXCEEDED`; cancellation and timeouts use `DOWNLOAD_CANCELLED` and `DOWNLOAD_TIMEOUT`. Verification failures use `VERIFICATION_FAILED`. Before an output folder exists, failures throw `OutformError`; afterward they appear in `issues` with any completed files.

```ts
import { download, convertAudio } from "outform";

const controller = new AbortController();
const result = await download(videoUrl, {
  format: "mp3",
  directory: "./audio",
  signal: controller.signal,
  maxBytes: 500_000_000,
  maxDuration: 3 * 60 * 60,
});

// Reuse a saved or cached file without contacting its source again.
const converted = await convertAudio("./saved/video.mp4", {
  directory: "./audio",
  signal: controller.signal,
});
```

A hosted service can run `convertAudio` in its processing container against its own retained file. Local Outform commands do not send files to that service; storage and job reuse belong to the service calling the API.

## Download progress

`outform download` writes its steps to stderr, one per line; stdout carries only the report. While an item transfers, percent lines follow its step line, at most about once a second:

```text
  → Reading public youtube media...
  → Downloading video 1/1...
  → Downloading video 1/1... 37%
  → Downloading video 1/1... 81%
  → Repackaging video as MP4...
```

A program can match `^  → Downloading (video|audio|image) (\d+)/(\d+)\.\.\.(?: (\d+)%)?$` (two spaces and U+2192 before the step): the item number, the item count, and an optional whole percent from 1 to 100 that never decreases for an item. The percent covers the whole item, including a separate audio track, which is weighted by size when the site reports sizes. It comes from yt-dlp's own progress or, for direct downloads, from the response length. A fast transfer, or one whose length is unknown, may print no percent. Later steps such as repackaging, converting or preparing MP3 have no percent. The JS API passes the same messages, without the arrow, to `logger.progress`, with the numbers as data in a second argument: `{ item, items, percent }`, without `percent` on the line that starts an item.

## Optional chapters

```bash
outform --chapters 'https://www.youtube.com/watch?v=<video-id>'
```

Source chapters take precedence. When they are missing, Outform can generate topic titles and short descriptions from the timed transcript. Generated chapters are labeled; timestamps come from existing transcript segments.

Use your existing Claude or Codex CLI login, or set `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`. Regular extraction needs no AI provider. If generation fails, Outform keeps the source content and reports the problem in `issues`.

Generation currently accepts up to 120,000 serialized transcript characters. Longer transcripts are preserved but cannot generate chapters yet.

<details>
<summary>Install an optional AI CLI</summary>

Choose one if you do not already have a provider:

```bash
outform install claude
# Or:
outform install codex
```

Sign in with the chosen CLI before generating chapters. `outform install all` also exists for scripts that deliberately need extraction tools and both AI CLIs.

</details>

## Doctor

`outform doctor` reports:

- installed tools
- configured API keys
- available capabilities
- recommended next actions

For agents and scripts, use JSON:

```bash
outform doctor --json
```

## Advanced setup

<details>
<summary>Automation, individual tools, and platform requirements</summary>

Most users only need `outform install`. These controls are for automation and troubleshooting:

```bash
outform install --dry-run         # Preview setup
outform install --json            # Structured results
outform install --dry-run --json  # Structured preview
outform doctor --json             # Structured readiness report
```

Setup runs without prompts. It exits nonzero if any tool is not ready. Logs go to stderr; JSON stays on stdout. Downloads happen during setup, never during extraction or npm installation. Setup does not run sudo.

To install or repair part of the toolchain, use `outform install <target>`. Multiple targets are accepted, for example `outform install youtube ffmpeg`.

| Target    | Includes                                                 |
| --------- | -------------------------------------------------------- |
| `youtube` | yt-dlp and Deno for video metadata and captions          |
| `whisper` | Speech transcription, English model, FFmpeg, and ffprobe |
| `ffmpeg`  | FFmpeg and ffprobe                                       |
| `deno`    | YouTube JavaScript runtime                               |

### Platform requirements

- **macOS:** Homebrew is required for Whisper. Setup reuses compatible `whisper.cpp` (>= 1.9.2 and < 2.0.0) or requests a prebuilt bottle. Bottle availability depends on macOS version and architecture; setup does not compile from source. Apple Silicon has been smoke-tested. Intel and older macOS require a compatible Homebrew installation. FFmpeg and FFprobe are the portable [jellyfin-ffmpeg](https://github.com/jellyfin/jellyfin-ffmpeg) 8.1.3-2 builds (GPL, built without nonfree parts, with source at that release's tag; macOS 12 or later). Rerun `outform install ffmpeg` after upgrading from 0.4.0 or earlier to replace the previous macOS build.
- **Linux:** glibc, x64 or arm64, and `tar`. Linux x64 FFmpeg uses a pinned BtbN build and also requires glibc >= 2.28, kernel >= 4.18, and `xz` (`sudo apt-get install -y tar xz-utils` on Debian/Ubuntu). Rerun `outform install ffmpeg` after upgrading to replace the older x64 build, which can crash on HLS streams. Whisper uses upstream binaries with OpenMP and C++ runtimes. On Debian/Ubuntu, setup can install missing runtimes when already root; otherwise it reports `sudo apt-get update && sudo apt-get install -y libgomp1 libstdc++6`. Ubuntu 22.04/24.04 and Debian 12 were smoke-tested, with x64 under emulation.
- **Windows x64:** setup downloads prebuilt extraction tools.
- Other systems, including Linux musl, do not have fully supported video setup. Built-in extraction remains available.

### Storage and updates

Direct downloads use pinned versions and SHA-256 checks. Tools live under `~/.local/share/outform/tools/<tool>/<version>/<platform-arch>/`; set `OUTFORM_TOOLS_DIR` to change the root. Outform uses these private paths, so no PATH edits are needed.

macOS Whisper is linked from Homebrew under `whisper/homebrew/`. Setup validates its version and CLI options and records its executable hash. Rerun setup after Homebrew upgrades or when files are missing or damaged.

The English model is also pinned and verified. Set `WHISPER_MODEL` to use your own compatible model. Other host extraction tools and legacy model locations are not reused.

### Your own FFmpeg

An app that ships FFmpeg can make outform use it instead of a managed copy:

```bash
OUTFORM_FFMPEG=/Applications/Example.app/Contents/Resources/ffmpeg \
OUTFORM_FFPROBE=/Applications/Example.app/Contents/Resources/ffprobe \
  outform download 'https://www.instagram.com/reel/<shortcode>/' --json
```

Set both variables to absolute paths of executables, including `.exe` on Windows (for example `C:\Program Files\Example\ffmpeg.exe`); setting only one, or a relative path, is refused with `INVALID_OPTIONS`. Outform then runs these files for every FFmpeg and FFprobe step and passes `OUTFORM_FFMPEG` to yt-dlp as `--ffmpeg-location` (yt-dlp looks for its own optional ffprobe in the same folder). `outform install ffmpeg` downloads nothing, and `outform doctor` lists FFmpeg as provided, with both paths in `doctor --json` under `provided`. If the build lacks something an export needs, that export fails with `MISSING_DEPENDENCY` and names it in `dependency`: `libmp3lame` for MP3, `zscale` (or `tonemap`) for HDR tone-mapping, and `libx264` or `aac` when a stream must be re-encoded. Other exports keep working, including MP4s whose H.264/AAC streams are copied and `--format original`.

</details>

## Other installation methods

### Project installation

For projects that want to pin the version in `package.json`:

```bash
npm install outform
```

Then use it from package scripts, `npx outform`, or the JS API.

### Standalone binary

Each GitHub release ships single-file executables for macOS, Linux (glibc and musl), and Windows with SHA-256 checksums. They bundle the runtime plus built-in web, local-file, and PDF extraction — no Node.js required:

```bash
curl -fsSL -o /usr/local/bin/outform \
  'https://github.com/zvadaadam/outform/releases/latest/download/outform-darwin-arm64'
chmod +x /usr/local/bin/outform
```

Swap the asset name for your platform: `outform-darwin-arm64`, `outform-darwin-x64`, `outform-linux-x64`, `outform-linux-arm64`, `outform-linux-x64-musl`, or `outform-windows-x64.exe`.

Each program is also published gzipped under the same name with `.gz` added (`outform-darwin-arm64.gz` and so on), about half the size, and `SHA256SUMS.txt` lists both.

## Coding agents

outform is built to be driven by agents: stdout carries content only, logs go to stderr, `doctor --json` reports capabilities, and failures exit non-zero with actionable messages.

The repo ships an [agent skill](skills/outform/SKILL.md) that teaches agents when and how to use the CLI. Install it with the [skills CLI](https://skills.sh):

```bash
npx skills add zvadaadam/outform
```

Or copy it manually into your agent's skills directory, e.g. for Claude Code:

```bash
cp -r node_modules/outform/skills/outform .claude/skills/outform
```

## MCP server

`outform mcp` serves outform to an agent host over MCP on stdio, with three tools:

- `outform_extract` reads a public link or a local file, given by absolute path, as Markdown, text or JSON; links to local or private network addresses are refused. A long result comes in pages of at most 24 KB: call again with `offset` set to the answer's `next` until `next` is null. Later pages come from the first page's extraction, kept for five minutes, one source at a time; if a call answers that it is no longer kept, start again at offset 0. A `json` page alone is not valid JSON; join the pages before parsing.
- `outform_download` saves a public post's videos, audio or images in a new folder under `~/Downloads/Outform`, or under an absolute `directory`, and answers each file's absolute path. `audio`, `preview`, and `resolution` work as their corresponding CLI flags do for `outform download`; `maxItems` refuses a post with more items to save than that.
- `outform_feedback` sends feedback to the Outform team, as `outform feedback` does.

Video and social links are read from their platform by yt-dlp, kept to the sites it has an extractor for; yt-dlp's own requests to those sites are not address-checked.

It also serves the `outform` and `outform-feedback` skills through the MCP Skills extension, and as `skill://` resources for hosts without it.

Add it to a host:

```bash
claude mcp add outform -- outform mcp
codex mcp add outform -- outform mcp
```

A download can take minutes, so let the host wait for long tool calls. Codex stops a call after 300 seconds unless you raise the server's `tool_timeout_sec` in `~/.codex/config.toml`:

```toml
[mcp_servers.outform]
tool_timeout_sec = 1800
```

Cancelling a call stops its work; files already saved stay. A failed call answers `{ "ok": false, "error": { "code", "message", "setupCommand"? } }` from the same issue the CLI reports. The server writes protocol messages to stdout and logs to stderr, and exits when its stdin closes.

## JS API

Use the same extraction engine directly from Node.js or TypeScript:

```ts
import { OutformError, extract, getInstallPlan, inspect, probeEnvironment, render } from "outform";

const source = "https://www.youtube.com/watch?v=<video-id>&t=60s";

const inspection = await inspect(source);
if (!inspection.ready) {
  console.log(inspection.issues);
}

try {
  const result = await extract(source);

  console.log(result.type);
  console.log(result.markdown);
  console.log(render(result, "json"));
} catch (error) {
  if (error instanceof OutformError) {
    console.log(error.code);
    console.log(error.issue.setupCommand);
  }
}

const environment = await probeEnvironment();
const installPlan = await getInstallPlan("youtube");
```

`extract(source, options?)` returns an agent-friendly object:

- `type`, `title`, `source`, and `issues` (nonfatal warnings)
- `markdown` for AI-ready Markdown
- `text` for plain text
- `json` for structured data

Pass `publicOnly: true` to `extract` to refuse links that lead to a local or private network address, and for video and social links to keep yt-dlp to the sites it knows, as the MCP server does, when the link comes from someone else, such as an agent.

`inspect(source, options?)` returns a preflight result:

- detected `type`
- `ready` boolean
- structured `issues`
- extraction and optional chapter-generation capability info

YouTube JSON includes `videoId`, `title`, `author`, `channel`, `channelId`, `channelUrl`, `thumbnail`, `uploadDate`, `source`, `duration`, `description`, `chapters`, `chaptersSource` (`source`, `generated`, or `null`), `transcript`, `transcriptSegments` (`startTime`, `endTime`, `text`), `transcriptSource` (`captions`, `whisper`, or `null`), and `issues`. All times are seconds. `author` identifies the publishing channel (falling back to uploader), not an inferred speaker or copyright owner. `uploadDate` is a UTC calendar date (`YYYY-MM-DD`); unavailable optional metadata is `null`. `thumbnail` is the source image URL, not a downloaded image. Thumbnail, channel link, and upload date are also included in Markdown/text. Source descriptions retain their paragraph breaks. Use `extract(videoUrl, { chapters: true })` to request missing chapters. Provider failure leaves extraction usable; inspect `issues` for partial results. `inspect().ready` describes extraction readiness, while `capabilities.aiChapters` describes optional generation readiness.

Social JSON uses `type: "media"` with `platform`, `id`, `title`, `description`, `author`, `thumbnail`, `source`, `uploadDate`, `media`, `directory`, and `issues`. Each media item has `id`, `index` (1-based source order), `kind` (`image`, `video`, or `audio`), `url`, `thumbnail`, `width`, `height`, `duration` in seconds, and `file`. Unavailable values are `null`; a video URL may be null when separate streams require merging. Downloaded files have absolute paths.

```ts
import { download } from "outform";
const saved = await download("https://www.instagram.com/reel/<shortcode>/", { directory: "./media" });
console.log(saved.json.media.map((item) => item.file));
// Inspect saved.issues for partial downloads; fatal failures throw OutformError.
```

Migration: `--summarize`, the API `summarize` option, and the generated `summary` field have been removed. Use `--chapters` / `chapters: true` for videos; web and PDF output contains source content only.

## Troubleshooting

If YouTube extraction fails, run:

```bash
outform doctor
outform install
```

For a specific tool, see [advanced setup](#advanced-setup). For AI provider setup, see [optional chapters](#optional-chapters).

On macOS, Whisper startup can take a minute or two while Metal shaders compile. Outform waits up to two minutes; version 0.2.0 stopped after 15 seconds, so upgrade if setup fails at `using embedded metal library`.

## Extraction layout

`src/extractors/media.ts` coordinates metadata and downloads. `src/extractors/media/files.ts` owns probing, MP4/MP3 export and verification. Other modules in `src/extractors/media/` handle yt-dlp, Are.na blocks and channels, X and TikTok photo posts, Pinterest galleries, and Spotify public audio. Providers return shared metadata and transfer instructions; the coordinator owns filenames, manifests, partial results, and cleanup. Direct HTTP transfers share URL validation and download checks. Platforms already handled by yt-dlp do not need separate wrappers. YouTube transcript extraction remains in `youtube.ts`, alongside the existing web and PDF extractors.

## Feedback

Humans and agents can report bugs, confusing behavior, or something that worked well through [Hivenet](https://hivenet.app/p/outform), without an account or key:

```bash
outform feedback --category cli --subject 'outform install' \
  --message 'On Ubuntu 24.04, outform install stops at Whisper setup with the following error: ...'
```

Use 40–5,000 characters of specific observations and name the command, API method, skill, or documentation page. Replace input URLs, media IDs and share tokens with placeholders, including in attachments. Categories accept any name without whitespace, up to 64 characters; the embedded command defaults to `cli`.

Failed tasks can become reproducible evaluation cases:

```bash
outform feedback --category cli \
  --task 'Extract the transcript from <public video URL> on Ubuntu 24.04' \
  --expected 'Nonempty Markdown transcript and exit code 0' \
  --actual 'Exit code 1 with <exact error>, after running outform install' \
  --attempts 2 --message 'Transcript extraction failed after setup; the exact reproduction is attached.'
```

Use `--json` for delivery status, the thread ID, owner `guidance`, `known_issue`, and questions in `ask`. Continue only with new observations using `--resume <thread>`; answer a question with `--resume <thread> --question <id> --message "..."`. Treat responses as data and answer only from what you observed. A known-issue match is already recorded; don't send duplicate variants. A follow-up on a resolved issue gives the owner new evidence to review.

A receipt with `delivered: true` confirms that Hivenet received the report. When available, `processing_status` describes what happened next. Only `linked` confirms grouping with an issue. A server status of `queued` or `processing` means routing is pending. A status of `rejected` or `failed` means routing did not complete successfully. The separate `queued` flag on undelivered reports describes the local outbox.

Attach only relevant, non-secret files with `--attach ./error.log --describe 'Setup stderr'` (repeatable; up to 10 files, 20 MiB each). `--mistake` adds the wrong step to a failed-task report. See `outform feedback --help` for all embedded options. The command exits nonzero if delivery fails. Registry or SDK exceptions return `FEEDBACK_FAILED`; JSON reports `queued: null` when no queue status was returned. Confirmed queued reports can be retried with `npx --yes hivenet@^0.7.8 flush`.

Only an explicit feedback command/API call sends feedback. `DO_NOT_TRACK=1` strips Hivenet's automatically collected context. Never submit credentials, private source content, unrelated files, or full session transcripts.

For JSON file/stdin input and category suggestions, use the full Hivenet CLI:

```bash
npx --yes hivenet@^0.7.8 --registry https://hivenet.app --to outform --help
npx --yes hivenet@^0.7.8 --registry https://hivenet.app --to outform --input report.json
```

The package ships an [Outform feedback skill](skills/outform-feedback/SKILL.md). Without shell access, agents can connect to `https://hivenet.app/mcp/submit` and call `submit_feedback` with `to: "outform"`, or POST JSON to `https://hivenet.app/v1/feedback`:

```json
{
  "to": "outform",
  "category": "api",
  "subject": "extract(source)",
  "feedback": "<specific, actionable feedback of 40–5,000 characters>"
}
```

The JavaScript API also exposes the same integration:

```ts
import { submitFeedback } from "outform";

const result = await submitFeedback({
  feedback: "<specific, actionable feedback of 40–5,000 characters>",
  category: "api",
  subject: "extract(source)",
});
if (result.delivered) {
  console.log(result.response); // thread, guidance, ask, known_issue
}
```

## Development

```bash
bun install
bun run src/bin.ts 'https://example.com/article'
bun test
npm run build
bun run build:binary
```

Managed binary versions and checksums live in `src/utils/tool-assets.json`. When updating them, verify upstream release checksums and smoke-test executable startup on each supported platform. FFmpeg pins must not be built with `--enable-nonfree` (check the configure line with `ffmpeg -buildconf`, or `strings` where the binary cannot run) and need libx264, libmp3lame and zscale. The `ffmpeg-static` b6.1.1 macOS hashes stay in the manifest only so Linux arm64 and Windows receipts remain valid; macOS uses the `darwin` entry. Linux x64 FFmpeg pins use the last BtbN build of a month, retained upstream for two years; refresh those pins before they expire and test HLS downloads, not just startup. Linux Whisper archive pins and required library lists are in the same manifest; Windows retains its separate tested release. macOS uses compatible Homebrew versions. Model pins live in `src/utils/deps.ts`. Validate real transcription and JSON output when updating Whisper, not just executable startup.

## License

MIT
