import { parseArgs } from "util";
import {
  render,
  resolveUrlType,
  extract,
  download,
  convertAudio,
  type ExtractFormat,
  type ExtractProvider,
  type DownloadOptions,
} from "./api";
import { checkDependencies, getDoctorReport } from "./utils/deps";
import { createStderrLogger, log, logError, logSuccess } from "./utils/log";
import { writeOutput } from "./output/formatter";
import { isValidSource } from "./utils/url";
import {
  formatSetupPlans,
  getSetupPlans,
  getSetupTargetLabels,
  isSetupTarget,
  installTargets,
  EXTRACTION_TARGETS,
  getSetupTargets,
} from "./setup";
import { runFeedbackCommand } from "./feedback";
import { OutformError, unknownSetupTargetIssue, invalidOptionsIssue } from "./errors";
import type { SetupTarget } from "./utils/deps";
import packageJson from "../package.json" with { type: "json" };

const { version } = packageJson;

const MCP_HELP = `
MCP server:
  outform mcp serves three tools to an agent host over stdio:
    outform_extract   read a public link or a local file, in pages of up to 24 KB
    outform_download  save a public post's media as files, under ~/Downloads/Outform by default
    outform_feedback  tell the Outform team what was broken, confusing or notably good
  It also serves the outform and outform-feedback skills, at skill://<name>/SKILL.md.
  Add it to a host:
    claude mcp add outform -- outform mcp
    codex mcp add outform -- outform mcp
  A download can take minutes, so let the host wait for long calls. Codex stops a call after
  300 s unless tool_timeout_sec is raised under [mcp_servers.outform] in ~/.codex/config.toml.
  Protocol messages go to stdout and logs to stderr; the server exits when stdin closes.
`.trim();

const HELP = `
outform - curl for AI-ready content

Give it a URL or file path. Get back clean content for humans, scripts, and coding agents.

Usage:
  outform <source> [options]
  outform download <url> [--audio] [--preview] [--resolution <height>] [--output <directory>] [--json|--text]
  outform audio <file> [--output <directory>] [--json|--text]
  outform [options]      Read a URL or file path from stdin
  outform doctor [--json]
  outform install [target ...] [--dry-run] [--json]
  outform feedback --message "<feedback>" [--json]
  outform mcp
  outform --check
  outform --help

Default behavior:
  Prints AI-ready Markdown to stdout.
  Prints logs and progress to stderr.
  Includes video title, channel, description, thumbnail URL, upload date, chapters, and timed transcript.
  Generates missing chapters only when requested with --chapters.
  Quote URLs that contain shell characters like ? or &.

Options:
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
  --help                   Show this help

Commands:
  doctor                   Show dependency and capability status
  install                  Prepare extraction tools and model (no target needed)
  install all              Also install both AI CLIs (optional)
  feedback                 Report feedback or a failed task without source URLs. See feedback --help
  download                 Save MP4 videos, MP3 audio and original images; see download --help
  audio                    Convert a local audio/video file to MP3 without downloading
  mcp                      Serve outform's tools to an agent host over MCP; see mcp --help

Media downloads:
  Instagram, X/Twitter, TikTok, Pinterest, Facebook, Reddit, Vimeo, and YouTube post/video URLs.
  X/Twitter photo carousels keep slide order, including videos on mixed posts.
  Public Are.na blocks can provide saved images, animated GIFs, and audio or video attachments.
  Are.na channel URLs save original files in channel order with a deduplicated media list.
  Share links (instagram.com/share/..., reddit.com/r/<name>/s/...) are followed to the post.
  Spotify episodes can provide public podcast audio. Use --preview for a track's public clip.
  Saves media and metadata.json under ./outform-downloads, or --output <directory>.
  MP4/MP3 exports require ffmpeg/ffprobe; run outform install ffmpeg. Ctrl-C removes temporary files.
  To use your own FFmpeg, set OUTFORM_FFMPEG and OUTFORM_FFPROBE to absolute paths; install then downloads none.
  Use --format original to preserve source formats. Are.na and Spotify originals need no setup.
  Each post gets its own folder. Restricted, removed, or rate-limited posts may be unavailable.

${MCP_HELP}

Setup prerequisites:
  macOS: Homebrew with a compatible Whisper bottle.
  Linux: glibc x64/arm64, tar, and OpenMP/C++ runtimes (libgomp1/libstdc++6 on Debian/Ubuntu).
  Linux x64 FFmpeg also needs glibc >= 2.28, kernel >= 4.18, and xz (xz-utils on Debian/Ubuntu).

Setup options:
  --dry-run                Show the setup plan without installing
  --json                   Return a machine-readable setup plan or result

Compatibility:
  --raw                    Alias for default source-only output
  --stdout                 Alias for default stdout output

Examples (replace the values in angle brackets):
  outform 'https://www.youtube.com/watch?v=<video-id>'
  outform --json 'https://example.com/article'
  outform --chapters 'https://www.youtube.com/watch?v=<video-id>'
  outform ./report.pdf
  outform ./notes.md
  outform download 'https://www.instagram.com/reel/<shortcode>/'
  outform download 'https://www.youtube.com/watch?v=<video-id>' --audio
  outform audio ./video.mp4
  outform doctor --json
  outform install
  outform install youtube
  printf '%s\\n' 'https://example.com?a=1&b=2' | outform
`.trim();

const DOWNLOAD_HELP = `
outform download <url> [options]

Save public media and metadata.json in a new folder under ./outform-downloads.
By default, save MP4 videos, MP3 audio and original images.
Are.na channels keep original formats and include a block index in metadata.json.

  --audio               Save audio only as MP3; skip photos
  --preview             Save a Spotify track's public clip in its original format by default
  --resolution <height> Preferred maximum on the shorter side (default 1080)
  --max-items <count>   Stop before saving files if the download exceeds this many items
  --output <dir>        Parent directory for saved files
  --json                Print the download report as JSON
  --text                Print the download report as plain text

Advanced formats:
  --format original  Preserve source formats, including MKV/WebM; best available
                     resolution unless --resolution is given
  --format mp4       Explicitly select the default export
  --format mp3       Same as --audio

Videos are fetched up to 1080p by default. The limit applies to the shorter side,
so 1080x1920 portrait video keeps its full size. Use --resolution 2160 or 720 to change it.
If every version is larger, Outform chooses the smallest available version.

Compatible MP4/MP3 files are preserved. Other media is repackaged or converted;
encoding can take time and slightly change quality. Original mode avoids encoding.
Silent videos remain silent. Audio-only export requires an audio track.
Use outform install youtube ffmpeg to prepare downloads without Whisper.
Set OUTFORM_FFMPEG and OUTFORM_FFPROBE (absolute paths, both or neither) to use your own FFmpeg.
X photo posts, Are.na images and Spotify previews need no setup.
Use --format original to save Are.na attachments and Spotify episodes without setup.
Restricted, removed or rate-limited posts may be unavailable.
Ctrl-C cancels work and removes temporary files; completed files remain.

Examples (replace the values in angle brackets):
  outform download 'https://www.youtube.com/watch?v=<video-id>'
  outform download 'https://www.youtube.com/watch?v=<video-id>' --audio --json
  outform download 'https://www.youtube.com/watch?v=<video-id>' --format original
  outform download 'https://www.youtube.com/watch?v=<video-id>' --resolution 2160
  outform download 'https://www.are.na/block/<block-id>'
  outform download 'https://www.are.na/<owner>/<channel>' --max-items 50
  outform download 'https://x.com/<account>/status/<post-id>'
  outform download 'https://open.spotify.com/track/<track-id>' --preview
`.trim();

const AUDIO_HELP = `
outform audio <file> [--output <directory>] [--json|--text]

Convert a saved audio or video file to MP3 without fetching its source again.
The input is preserved. Existing MP3 bytes are copied; other audio is encoded at 192 kbps.
The output is fully decoded and hashed before it is saved with metadata.json.
Run outform install ffmpeg first. Ctrl-C cancels and removes temporary files.

Example:
  outform audio ./video.mp4 --output ./audio --json
`.trim();

export interface CliOptions {
  url: string;
  chapters: boolean;
  format: ExtractFormat;
  lang: string;
  provider: ExtractProvider | undefined;
  output: string | undefined;
}

async function readUrlFromStdin(): Promise<string | undefined> {
  if (process.stdin.isTTY) {
    return undefined;
  }

  let input = "";

  for await (const chunk of process.stdin) {
    input += chunk.toString();
  }

  const firstLine = input
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);

  return firstLine || undefined;
}

function resolveFormat(values: Record<string, unknown>, mediaCommand = false): ExtractFormat {
  const json = values.json as boolean;
  const text = values.text as boolean;
  const selected = values.format as string | undefined;
  const format = mediaCommand && ["mp4", "mp3", "original"].includes(selected ?? "") ? "md" : (selected ?? "md");

  if (json && text) {
    throw new Error("Choose only one of --json or --text.");
  }

  if (!["md", "txt", "json"].includes(format)) {
    throw new Error(`Invalid format: ${format}. Use ${mediaCommand ? "mp4, mp3, or original" : "md, txt, or json"}.`);
  }

  if (json) return "json";
  if (text) return "txt";
  return format as ExtractFormat;
}

function resolveMediaFormat(values: Record<string, unknown>, converting: boolean): DownloadOptions["format"] {
  const selected = values.format;
  const format = selected === "mp4" || selected === "mp3" || selected === "original" ? selected : undefined;
  if ((values.audio || converting) && format && format !== "mp3")
    throw new Error("Audio export produces MP3. Use --format mp3, or omit --audio to keep the video.");
  return format ?? (values.audio || converting ? "mp3" : undefined);
}

function positiveOption(value: string | undefined, flag: string, hint: string): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) === 0)
    throw new Error(`Invalid --${flag}: ${value}. ${hint}`);
  return Number(value);
}

function resolveChapters(values: Record<string, unknown>): boolean {
  const raw = values.raw as boolean;
  const chaptersRequested = values.chapters as boolean;

  if (raw && chaptersRequested) {
    throw new Error("Use either --chapters or --raw, not both.");
  }

  return chaptersRequested;
}

function resolveProvider(values: Record<string, unknown>, chaptersRequested: boolean): ExtractProvider | undefined {
  const provider = values.provider as string | undefined;

  if (!provider) {
    return undefined;
  }

  if (!["claude", "codex", "none"].includes(provider)) {
    throw new Error(`Unknown provider "${provider}". Use: claude, codex, or none.`);
  }

  if (!chaptersRequested && provider !== "none") {
    throw new Error("Use --provider together with --chapters.");
  }

  return provider as ExtractProvider;
}

async function emitOutput(content: string, outputPath?: string): Promise<void> {
  if (!outputPath || outputPath === "-") {
    process.stdout.write(content);
    return;
  }

  await writeOutput(outputPath, content);
  logSuccess(`Saved to ${outputPath}`);
}

async function runDoctor(jsonOutput: boolean): Promise<void> {
  if (jsonOutput) {
    const report = await getDoctorReport();
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    return;
  }

  await checkDependencies();
}

function cliError(error: unknown, jsonOutput: boolean, setup = false): void {
  const issue =
    error instanceof OutformError
      ? error.issue
      : invalidOptionsIssue(error instanceof Error ? error.message : String(error));
  if (jsonOutput)
    process.stdout.write(
      JSON.stringify({ ...(setup ? { ready: false, results: [] } : {}), issues: [issue] }, null, 2) + "\n",
    );
  logError(issue.message);
  process.exitCode = 1;
}

async function runSetupCommand(requested: string[], shouldRun: boolean, jsonOutput = false): Promise<void> {
  const targets: SetupTarget[] = [];
  if (requested.includes("all") && requested.length > 1)
    throw new OutformError(invalidOptionsIssue("Use install all on its own, or name individual targets."));
  if (!requested.length) targets.push(...EXTRACTION_TARGETS);
  else if (requested[0] === "all") targets.push(...getSetupTargets());
  else
    for (const target of requested) {
      if (!isSetupTarget(target)) throw new OutformError(unknownSetupTargetIssue(target, getSetupTargetLabels()));
      targets.push(target);
    }
  if (!shouldRun) {
    const plans = await getSetupPlans(targets);
    process.stdout.write((jsonOutput ? JSON.stringify({ plans }, null, 2) : formatSetupPlans(plans)) + "\n");
    return;
  }
  const report = await installTargets(targets);
  if (jsonOutput) process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  if (!report.ready) process.exitCode = 1;
  else if (!requested.length) logSuccess("Extraction setup is ready. Chapter generation is optional.");
}

export async function run(args: string[]): Promise<void> {
  if (args[0] === "mcp") {
    if (args.includes("--help") || args.includes("-h")) {
      process.stdout.write(MCP_HELP + "\n");
      return;
    }
    // Loaded only here, so every other command starts without the MCP SDK.
    const { serveMcp } = await import("./mcp");
    await serveMcp(args.slice(1));
    return;
  }
  if (args[0] === "feedback") {
    try {
      await runFeedbackCommand(args.slice(1));
    } catch (error) {
      cliError(error, args.includes("--json"));
    }
    return;
  }
  if (args.includes("--summarize")) {
    cliError(
      new Error(
        "--summarize has been removed. Outform returns source content; use --chapters for missing YouTube chapters.",
      ),
      args.includes("--json"),
    );
    return;
  }
  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: {
        raw: { type: "boolean", default: false },
        stdout: { type: "boolean", default: false },
        chapters: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        audio: { type: "boolean", default: false },
        preview: { type: "boolean", default: false },
        text: { type: "boolean", default: false },
        output: { type: "string" },
        format: { type: "string" },
        resolution: { type: "string" },
        "max-items": { type: "string" },
        lang: { type: "string", default: "en" },
        provider: { type: "string" },
        run: { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
        check: { type: "boolean", default: false },
        version: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      allowPositionals: true,
    });
  } catch (error) {
    cliError(error, args.includes("--json"), args[0] === "install" || args[0] === "setup");
    return;
  }

  const { values, positionals } = parsed;
  const command = positionals[0];

  if (values.help) {
    process.stdout.write((command === "download" ? DOWNLOAD_HELP : command === "audio" ? AUDIO_HELP : HELP) + "\n");
    return;
  }

  if (values.version) {
    console.log(`outform v${version}`);
    return;
  }

  if (values.preview && command !== "download") {
    cliError(new Error("Use --preview with outform download and a Spotify track URL."), values.json);
    return;
  }

  try {
    if (command === "doctor") {
      await runDoctor(values.json as boolean);
      return;
    }

    if (command === "setup") {
      await runSetupCommand(positionals.slice(1), Boolean(values.run) && !values["dry-run"], values.json);
      return;
    }

    if (command === "install") {
      await runSetupCommand(positionals.slice(1), !values["dry-run"], values.json);
      return;
    }

    if (values.check) {
      await runDoctor(false);
      return;
    }
  } catch (error) {
    cliError(error, args.includes("--json"), args[0] === "install" || args[0] === "setup");
    return;
  }

  const downloading = command === "download";
  const converting = command === "audio";
  if (values.audio && !downloading && !converting) {
    cliError(
      new Error("Use --audio with outform download, or outform audio <file> for local conversion."),
      values.json,
    );
    return;
  }
  if (!downloading && (values.resolution !== undefined || values["max-items"] !== undefined)) {
    const option = values.resolution !== undefined ? "--resolution" : "--max-items";
    cliError(new Error(`Use ${option} with outform download.`), values.json);
    return;
  }
  if ((downloading || converting) && (values.chapters || values.provider || values.raw || positionals.length > 2)) {
    cliError(
      new Error(
        "Use outform download <url> [--output <directory>] [--json|--text]. Chapter and provider options apply to extraction only.",
      ),
      values.json,
    );
    return;
  }
  const url = positionals[downloading || converting ? 1 : 0] ?? (await readUrlFromStdin());
  if (!url) {
    cliError(
      new Error("No source provided. Pass a URL or file path, or pipe one on stdin. Run `outform --help` for usage."),
      values.json,
    );
    return;
  }

  if (!(await isValidSource(url))) {
    cliError(new Error(`Invalid URL or file path: ${url}`), values.json);
    return;
  }

  let format: ExtractFormat;
  let chaptersRequested: boolean;
  let provider: ExtractProvider | undefined;
  let mediaFormat: DownloadOptions["format"];
  let resolution: number | undefined;
  let maxItems: number | undefined;

  try {
    format = resolveFormat(values, downloading || converting);
    if (downloading || converting) mediaFormat = resolveMediaFormat(values, converting);
    resolution = positiveOption(values.resolution, "resolution", "Use a height in pixels, such as 720 or 2160.");
    maxItems = positiveOption(values["max-items"], "max-items", "Use a positive number of items, such as 50.");
    chaptersRequested = resolveChapters(values);
    provider = resolveProvider(values, chaptersRequested);
  } catch (error) {
    cliError(error, args.includes("--json"), args[0] === "install" || args[0] === "setup");
    return;
  }

  const options: CliOptions = {
    url,
    chapters: chaptersRequested,
    format,
    lang: values.lang as string,
    provider,
    output: values.output as string | undefined,
  };

  const controller = new AbortController();
  let interrupted = 0;
  const interrupt = () => {
    interrupted = 130;
    controller.abort();
  };
  const terminate = () => {
    interrupted = 143;
    controller.abort();
  };
  if (downloading || converting) {
    process.once("SIGINT", interrupt);
    process.once("SIGTERM", terminate);
  }
  try {
    if (downloading || converting) {
      const saveOptions = { directory: options.output, logger: createStderrLogger(), signal: controller.signal };
      const result = converting
        ? await convertAudio(url, saveOptions)
        : await download(url, { ...saveOptions, format: mediaFormat, resolution, maxItems, preview: values.preview });
      await emitOutput(render(result, options.format));
      if (result.issues.length) {
        const saved = result.json.media.filter((asset) => asset.file).length;
        logError(
          `Download incomplete: ${saved} file(s) saved. See the issues in the result. Saved files and metadata: ${result.json.directory}`,
        );
        process.exitCode = 1;
      }
      return;
    }
    const urlType = await resolveUrlType(url);
    log(`Detected type: ${urlType}`);

    const result = await extract(url, {
      chapters: options.chapters,
      lang: options.lang,
      provider: options.provider,
      urlType,
      logger: createStderrLogger(),
    });

    await emitOutput(render(result, options.format), options.output);
  } catch (error) {
    cliError(error, args.includes("--json"), args[0] === "install" || args[0] === "setup");
    return;
  } finally {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", terminate);
    if (interrupted) process.exitCode = interrupted;
  }
}
