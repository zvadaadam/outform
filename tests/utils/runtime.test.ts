import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile, readlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { zipSync, strToU8 } from "fflate";
import assets from "../../src/utils/tool-assets.json";
import { findWhisperModel, formatDoctorReport, hasCommand, probeEnvironment } from "../../src/utils/deps";
import {
  hasManagedTool,
  managedToolDirectory,
  recordManagedTool,
  spawn,
  toolPath,
  verifyWhisperExecutable,
  waitForResult,
} from "../../src/utils/process";
import { getSetupPlans, installTargets } from "../../src/setup";
import { createManagedTools } from "../fixtures/tools";

// These executable fixtures exercise Unix process resolution; Windows binaries are covered by setup CI.
describe.skipIf(process.platform === "win32")("owned extraction runtimes", () => {
  let root: string;
  let host: string;
  const original = { ...process.env };
  let fetchSpy: ReturnType<typeof spyOn> | undefined;
  const hashes = { ...assets.deno.sha256 };
  const macAssets = assets.ffmpeg.darwin.assets as Record<string, { name: string; sha256: string }>;
  const macHashes = Object.fromEntries(Object.entries(macAssets).map(([arch, asset]) => [arch, asset.sha256]));

  async function executable(path: string, body: string) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `#!/bin/sh\n${body}\n`);
    await chmod(path, 0o755);
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "outform-owned-"));
    host = join(root, "host");
    await mkdir(host);
    process.env.OUTFORM_TOOLS_DIR = join(root, "managed");
    process.env.PATH = host;
    delete process.env.WHISPER_MODEL;
    delete process.env.OUTFORM_FFMPEG;
    delete process.env.OUTFORM_FFPROBE;
  });

  afterEach(async () => {
    fetchSpy?.mockRestore();
    fetchSpy = undefined;
    Object.assign(assets.deno.sha256, hashes);
    for (const [arch, asset] of Object.entries(macAssets)) asset.sha256 = macHashes[arch]!;
    for (const name of ["OUTFORM_TOOLS_DIR", "PATH", "WHISPER_MODEL", "OUTFORM_FFMPEG", "OUTFORM_FFPROBE"]) {
      if (original[name] === undefined) delete process.env[name];
      else process.env[name] = original[name];
    }
    await rm(root, { recursive: true, force: true });
  });

  test("ignores host tools in both probing and execution", async () => {
    await executable(join(host, "deno"), 'echo "deno 1.0.0"');
    expect(await hasCommand("deno")).toBe(false);
    expect(await spawn(["deno", "--version"]).exited).not.toBe(0);
    const plans = await getSetupPlans(["deno"]);
    expect(plans[0]?.installed).toBe(false);
    expect(plans[0]?.steps?.[0]?.kind).toBe("zip");
    expect(await readFile(join(host, "deno"), "utf8")).toContain("deno 1.0.0");
  });

  test("allows Whisper startup to exceed the old 15-second deadline", async () => {
    await executable(
      toolPath("whisper-cli"),
      '/bin/sleep 16\necho "usage: whisper-cli --model --file --output-json --output-file"',
    );
    await expect(verifyWhisperExecutable()).resolves.toBeUndefined();
  }, 25_000);

  test("identifies a Whisper startup timeout instead of reporting a runtime failure", async () => {
    await executable(toolPath("whisper-cli"), "exec /bin/sleep 30");
    await expect(verifyWhisperExecutable(50)).rejects.toThrow("whisper-cli startup timed out after 0.05 seconds");
  });

  test("requires a receipt, selects owned executable, and detects changed bytes", async () => {
    await executable(join(host, "deno"), 'echo "host tool"');
    await executable(toolPath("deno"), 'echo "deno 2.9.8"');
    expect(await hasCommand("deno")).toBe(false);
    await recordManagedTool("deno");
    expect(await hasCommand("deno")).toBe(true);
    expect((await waitForResult(spawn(["deno", "--version"]))).stdout.trim()).toBe("deno 2.9.8");
    await executable(toolPath("deno"), 'echo "corrupt"');
    expect(await hasCommand("deno")).toBe(false);
    expect((await getSetupPlans(["deno"]))[0]?.installed).toBe(false);
  });

  test("rejects outdated provenance even if the executable remains runnable", async () => {
    await executable(toolPath("deno"), 'echo "deno 2.9.8"');
    await recordManagedTool("deno");
    const path = join(managedToolDirectory("deno"), "receipt.json");
    const receipt = JSON.parse(await readFile(path, "utf8"));
    receipt.version = "v1.0.0";
    await writeFile(path, JSON.stringify(receipt));
    expect(await hasManagedTool("deno")).toBe(false);
    expect((await getSetupPlans(["deno"]))[0]?.steps?.[0]?.kind).toBe("zip");
  });

  test("uses caller-provided FFmpeg and FFprobe for every run, doctor and install, without downloading", async () => {
    const ffmpeg = join(root, "app", "bin", "media-encoder");
    const ffprobe = join(root, "app", "probe", "media-probe");
    await executable(ffmpeg, 'echo "ffmpeg version 9.0 provided"');
    await executable(ffprobe, 'echo "ffprobe version 9.0 provided"');
    process.env.OUTFORM_FFMPEG = ffmpeg;
    process.env.OUTFORM_FFPROBE = ffprobe;
    fetchSpy = spyOn(globalThis, "fetch");

    expect(toolPath("ffmpeg")).toBe(ffmpeg);
    expect(toolPath("ffprobe")).toBe(ffprobe);
    expect((await waitForResult(spawn(["ffmpeg", "-version"]))).stdout).toContain("ffmpeg version 9.0 provided");
    expect((await waitForResult(spawn(["ffprobe", "-version"]))).stdout).toContain("ffprobe version 9.0 provided");
    expect(await hasCommand("ffmpeg")).toBe(true);
    expect(await hasCommand("ffprobe")).toBe(true);

    const report = await probeEnvironment();
    expect(report.tools.find((tool) => tool.id === "ffmpeg")).toMatchObject({
      found: true,
      provided: { ffmpeg, ffprobe },
    });
    expect(formatDoctorReport(report)).toContain(`✓ provided ffmpeg`);
    expect(formatDoctorReport(report)).toContain(`${ffmpeg}, ${ffprobe}`);

    const plan = (await getSetupPlans(["ffmpeg"]))[0];
    expect(plan).toMatchObject({ installed: true, steps: [] });
    expect(await installTargets(["ffmpeg"])).toEqual({ ready: true, results: [{ target: "ffmpeg", status: "ready" }] });
    expect(fetchSpy).not.toHaveBeenCalled();
    // Nothing is recorded or installed in the managed tool directory.
    expect(await Bun.file(join(managedToolDirectory("ffmpeg"), "receipt.json")).exists()).toBe(false);
  });

  test.each([
    [{ OUTFORM_FFMPEG: "/opt/app/ffmpeg" }, "OUTFORM_FFMPEG is set without OUTFORM_FFPROBE"],
    [{ OUTFORM_FFPROBE: "/opt/app/ffprobe" }, "OUTFORM_FFPROBE is set without OUTFORM_FFMPEG"],
    [{ OUTFORM_FFMPEG: "bin/ffmpeg", OUTFORM_FFPROBE: "/opt/app/ffprobe" }, "OUTFORM_FFMPEG must be an absolute path"],
  ])("refuses an incomplete FFmpeg override %j in doctor and install", async (variables, message) => {
    Object.assign(process.env, variables);
    fetchSpy = spyOn(globalThis, "fetch");
    expect(await hasCommand("ffmpeg")).toBe(false);
    const report = await probeEnvironment();
    expect(report.tools.find((tool) => tool.id === "ffmpeg")?.found).toBe(false);
    expect(report.recommendedActions[0]).toContain(message);
    await expect(getSetupPlans(["ffmpeg"])).rejects.toThrow(message);
    const install = await installTargets(["ffmpeg"]);
    expect(install.ready).toBe(false);
    expect(install.results[0]?.issue?.message).toContain(message);
    expect(install.results[0]?.issue?.message).not.toContain("..");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("reports a provided FFmpeg path that is not an executable file", async () => {
    process.env.OUTFORM_FFMPEG = join(root, "missing", "ffmpeg");
    process.env.OUTFORM_FFPROBE = join(root, "missing", "ffprobe");
    const install = await installTargets(["ffmpeg"]);
    expect(install.results[0]?.issue?.message).toContain(
      `OUTFORM_FFMPEG points to ${join(root, "missing", "ffmpeg")}, which is not an executable file`,
    );
  });

  test("the tool fixture never writes over a provided FFmpeg pair", async () => {
    const [ffmpeg, ffprobe] = [join(root, "app", "ffmpeg"), join(root, "app", "ffprobe")];
    await executable(ffmpeg, "exit 1");
    await executable(ffprobe, "exit 2");
    const before = [await readFile(ffmpeg, "utf8"), await readFile(ffprobe, "utf8")];
    process.env.OUTFORM_FFMPEG = ffmpeg;
    process.env.OUTFORM_FFPROBE = ffprobe;
    const tools = await createManagedTools(["yt-dlp", "ffmpeg", "ffprobe"]);
    try {
      expect([await readFile(ffmpeg, "utf8"), await readFile(ffprobe, "utf8")]).toEqual(before);
      for (const command of ["yt-dlp", "ffmpeg", "ffprobe"]) {
        expect(tools.path(command).startsWith(`${tools.root}/`)).toBe(true);
        expect(await readFile(tools.path(command), "utf8")).toStartWith("#!/bin/sh\nprintf");
      }
      expect(tools.env).toMatchObject({ OUTFORM_FFMPEG: "", OUTFORM_FFPROBE: "" });
    } finally {
      await rm(tools.root, { recursive: true, force: true });
    }
  });

  test("doctor does not call a provided pair found when its FFprobe path is missing", async () => {
    const ffmpeg = join(root, "app", "bin", "media-encoder");
    await executable(ffmpeg, 'echo "ffmpeg version 9.0 provided"');
    process.env.OUTFORM_FFMPEG = ffmpeg;
    process.env.OUTFORM_FFPROBE = join(root, "missing", "ffprobe");
    const report = await probeEnvironment();
    expect(report.tools.find((tool) => tool.id === "ffmpeg")?.found).toBe(false);
    expect(formatDoctorReport(report)).not.toContain("✓ provided");
  });

  test.skipIf(process.platform !== "darwin")(
    "macOS installs the pinned jellyfin-ffmpeg archive and records its two executables",
    async () => {
      const plan = (await getSetupPlans(["ffmpeg"]))[0];
      const asset = macAssets[process.arch]!;
      expect(plan?.steps).toEqual([
        {
          kind: "tar",
          url: `https://github.com/jellyfin/jellyfin-ffmpeg/releases/download/v8.1.3-2/${asset.name}`,
          sha256: asset.sha256,
          destination: dirname(toolPath("ffmpeg")),
          label: "ffmpeg/ffprobe jellyfin-8.1.3-2",
          directory: "",
          files: ["ffmpeg", "ffprobe"],
        },
      ]);
      // An archive shaped like Jellyfin's: both executables at its root.
      const staging = join(root, "archive");
      for (const command of ["ffmpeg", "ffprobe"])
        await executable(join(staging, command), `echo "${command} version 8.1.3-Jellyfin"`);
      const archive = join(root, "ffmpeg.tar.xz");
      expect(
        (await waitForResult(spawn(["/usr/bin/tar", "-cJf", archive, "-C", staging, "ffmpeg", "ffprobe"]))).exitCode,
      ).toBe(0);
      const bytes = await readFile(archive);
      asset.sha256 = createHash("sha256").update(bytes).digest("hex");
      const requested: string[] = [];
      fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        requested.push(String(input));
        return new Response(bytes);
      });
      process.env.PATH = `${host}:/usr/bin:/bin`;
      expect((await installTargets(["ffmpeg"])).ready).toBe(true);
      expect(requested.map((url) => basename(url))).toEqual([asset.name]);
      expect(await hasManagedTool("ffmpeg")).toBe(true);
      expect((await waitForResult(spawn(["ffprobe", "-version"]))).stdout).toContain("ffprobe version 8.1.3-Jellyfin");
    },
  );

  test("upgrades legacy FFmpeg on Linux x64 and macOS while preserving other platforms' receipts", async () => {
    const directory = join(process.env.OUTFORM_TOOLS_DIR!, "ffmpeg", "b6.1.1", `${process.platform}-${process.arch}`);
    const files: Record<string, string> = {};
    for (const command of ["ffmpeg", "ffprobe"]) {
      const path = join(directory, "bin", command);
      await executable(path, `echo "${command} version 6.1.1"`);
      files[command] = createHash("sha256")
        .update(await readFile(path))
        .digest("hex");
    }
    const { version, baseUrl, sha256 } = assets.ffmpeg;
    await writeFile(
      join(directory, "receipt.json"),
      JSON.stringify({
        release: createHash("sha256").update(JSON.stringify({ version, baseUrl, sha256 })).digest("hex"),
        version: "b6.1.1",
        platform: process.platform,
        arch: process.arch,
        files,
      }),
    );
    const needsUpgrade = (process.platform === "linux" && process.arch === "x64") || process.platform === "darwin";
    expect(await hasManagedTool("ffmpeg")).toBe(!needsUpgrade);
    expect(await hasManagedTool("ffprobe")).toBe(!needsUpgrade);
    expect((await getSetupPlans(["ffmpeg"]))[0]?.installed).toBe(!needsUpgrade);
  });

  async function stubDownload(version: string) {
    const plan = (await getSetupPlans(["deno"]))[0];
    const step = plan?.steps?.[0];
    if (step?.kind !== "zip") throw new Error("Expected a Deno archive plan");
    const fixture = zipSync({ [basename(toolPath("deno"))]: strToU8(`#!/bin/sh\necho "deno ${version}"\n`) });
    const name = basename(new URL(step.url).pathname);
    (assets.deno.sha256 as Record<string, string>)[name] = createHash("sha256").update(fixture).digest("hex");
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async () => new Response(fixture));
  }

  test("repairs a corrupt owned tool and reuses the repaired installation on rerun", async () => {
    await executable(join(host, "deno"), 'echo "host remains untouched"');
    await executable(toolPath("deno"), 'echo "deno 2.9.8"');
    await recordManagedTool("deno");
    await writeFile(toolPath("deno"), "incomplete download");
    await stubDownload("2.9.8");
    expect((await installTargets(["deno"])).ready).toBe(true);
    expect(await hasManagedTool("deno")).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect((await installTargets(["deno"])).ready).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(await readFile(join(host, "deno"), "utf8")).toContain("host remains untouched");
  });

  test("does not record readiness for a downloaded executable reporting the wrong version", async () => {
    await stubDownload("1.0.0");
    const report = await installTargets(["deno"]);
    expect(report.ready).toBe(false);
    expect(report.results[0]?.issue?.message).toContain("Deno must be v2.9.8");
    expect(await hasManagedTool("deno")).toBe(false);
  });

  test("model overrides must be explicit and valid; legacy home models are ignored", async () => {
    const model = join(root, "custom.bin");
    process.env.WHISPER_MODEL = model;
    expect(await findWhisperModel()).toBeNull();
    await writeFile(model, "custom model");
    expect(await findWhisperModel()).toBe(model);
    await writeFile(model, "");
    expect(await findWhisperModel()).toBeNull();
    delete process.env.WHISPER_MODEL;
    expect(await findWhisperModel()).toBeNull();
  });
  async function readyAudioDependencies() {
    await executable(toolPath("ffmpeg"), 'echo "ffmpeg version 6.1.1"');
    await executable(toolPath("ffprobe"), 'echo "ffprobe version 6.1.1"');
    await recordManagedTool("ffmpeg");
    process.env.WHISPER_MODEL = join(root, "model.bin");
    await writeFile(process.env.WHISPER_MODEL, "explicit test model");
  }

  test.skipIf(process.platform !== "darwin")(
    "adopts Homebrew Whisper and revalidates changed executables",
    async () => {
      await readyAudioDependencies();
      const prefix = join(root, "Cellar", "whisper.cpp", "1.9.4");
      const binary = join(prefix, "bin", "whisper-cli");
      const help = 'echo "usage: whisper-cli --model --file --output-json --output-file"';
      await executable(binary, help);
      await executable(
        join(host, "brew"),
        `case "$1" in
      list) echo "whisper.cpp 1.9.4" ;;
      --prefix) echo '${prefix}' ;;
      *) exit 99 ;;
    esac`,
      );
      expect((await installTargets(["whisper"])).ready).toBe(true);
      expect(await readlink(toolPath("whisper-cli"))).toBe(binary);
      expect(await hasCommand("whisper-cli")).toBe(true);
      expect((await getSetupPlans(["whisper"])).every((plan) => plan.installed)).toBe(true);
      await executable(binary, help + "\n# Homebrew upgraded this executable");
      expect(await hasCommand("whisper-cli")).toBe(false);
      expect((await installTargets(["whisper"])).ready).toBe(true);
      await executable(binary, 'echo "usage: incompatible CLI"');
      const report = await installTargets(["whisper"]);
      expect(report.ready).toBe(false);
      expect(report.results.find((result) => result.target === "whisper")?.issue?.message).toContain(
        "required model, audio, and JSON",
      );
      expect(await hasCommand("whisper-cli")).toBe(false);
    },
  );

  test.skipIf(process.platform !== "darwin")(
    "rejects an unsupported linked Homebrew version even when an older keg exists",
    async () => {
      await readyAudioDependencies();
      const prefix = join(root, "Cellar", "whisper.cpp", "2.0.0");
      await executable(
        join(prefix, "bin", "whisper-cli"),
        'echo "usage: whisper-cli --model --file --output-json --output-file"',
      );
      await executable(
        join(host, "brew"),
        `case "$1" in
      list) echo "whisper.cpp 1.9.4 2.0.0" ;;
      --prefix) echo '${prefix}' ;;
      *) exit 99 ;;
    esac`,
      );
      const report = await installTargets(["whisper"]);
      expect(report.ready).toBe(false);
      expect(report.results.find((result) => result.target === "whisper")?.issue?.message).toContain(
        "Linked Homebrew whisper.cpp 2.0.0 is unsupported",
      );
      expect(await hasCommand("whisper-cli")).toBe(false);
    },
  );

  test.skipIf(process.platform !== "linux")(
    "tracks bundled Whisper libraries and runtime startup in readiness",
    async () => {
      const files = (assets.whisper.linux.files as Record<string, string[]>)[process.arch]!;
      await executable(toolPath("whisper-cli"), 'echo "usage: whisper-cli --model --file --output-json --output-file"');
      for (const file of files.filter((file) => file !== "whisper-cli")) {
        await writeFile(join(dirname(toolPath("whisper-cli")), file), "library fixture");
      }
      await recordManagedTool("whisper");
      expect(await hasCommand("whisper-cli")).toBe(true);
      const library = join(dirname(toolPath("whisper-cli")), "libggml.so");
      await writeFile(library, "damaged library");
      expect(await hasCommand("whisper-cli")).toBe(false);
      await recordManagedTool("whisper");
      await executable(toolPath("whisper-cli"), 'echo "libgomp.so.1: cannot open shared object file" >&2; exit 127');
      await recordManagedTool("whisper");
      expect(await hasCommand("whisper-cli")).toBe(false);
    },
  );
  test.skipIf(process.platform !== "darwin")("requests a Homebrew bottle when Whisper is not installed", async () => {
    await readyAudioDependencies();
    const prefix = join(root, "Cellar", "whisper.cpp", "1.9.4");
    const marker = join(root, "bottle-installed");
    await executable(
      join(prefix, "bin", "whisper-cli"),
      'echo "usage: whisper-cli --model --file --output-json --output-file"',
    );
    await executable(
      join(host, "brew"),
      `case "$1" in
      list) if [ -f '${marker}' ]; then echo "whisper.cpp 1.9.4"; else exit 1; fi ;;
      install) [ "$2" = '--force-bottle' ] && [ "$3" = 'whisper.cpp' ] && : > '${marker}' ;;
      --prefix) echo '${prefix}' ;;
      *) exit 99 ;;
    esac`,
    );
    expect((await installTargets(["whisper"])).ready).toBe(true);
    expect(await readFile(marker, "utf8")).toBe("");
    expect(await hasCommand("whisper-cli")).toBe(true);
  });
});
