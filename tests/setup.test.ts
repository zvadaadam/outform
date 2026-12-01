import { describe, test, expect } from "bun:test";
import {
  describeSetupStep,
  formatSetupPlan,
  getSetupTargetLabels,
  ytDlpAssetName,
  compatibleWhisperVersion,
  type SetupPlan,
} from "../src/setup";
import { installHintsFor, manualInstallHintsFor } from "../src/utils/deps";
import assets from "../src/utils/tool-assets.json";

describe("pinned yt-dlp", () => {
  test("is 2026.11.23 with every platform's SHA-256 from the release's SHA2-256SUMS", () => {
    expect(assets.youtube.version).toBe("2026.11.23");
    expect(assets.youtube.baseUrl).toBe("https://github.com/yt-dlp/yt-dlp/releases/download/2026.11.23/");
    // Copied from https://github.com/yt-dlp/yt-dlp/releases/download/2026.11.23/SHA2-256SUMS
    expect(assets.youtube.sha256).toEqual({
      "yt-dlp.exe": "622ed48023cac1daa52a3bf3a6ac38f03514de214b5f0fa069389fd0f6d17e5c",
      "yt-dlp_arm64.exe": "9bb324203d02970b70dab6c9f6a48bd5ff185db7859d562cdacd1dc655ccb72a",
      "yt-dlp_linux": "249ddb058234276bc449b9cd9492aad9f133bda5923c61a9e39983ae114ef17d",
      "yt-dlp_linux_aarch64": "fb847a2e4a9ddc8cf5fcfb4bb7f42ba8969ecf72068def0278074f9d300bd13c",
      "yt-dlp_macos": "57654854886d0398a798895aadf5173e2749fbb5e249b9f3728022ab376e11fb",
      "yt-dlp_musllinux": "2c8e854c85f713bee8fa654ba40f39952f0885d9581b90fe7c911ffa56ee2366",
      "yt-dlp_musllinux_aarch64": "af5ea01471dc4ba7df0093ab089c27c156fc2ee9d0210e2bb3a498c13b44f16b",
    });
  });
});

describe("ytDlpAssetName", () => {
  test("maps linux architectures to standalone binaries", () => {
    expect(ytDlpAssetName("linux", "x64")).toBe("yt-dlp_linux");
    expect(ytDlpAssetName("linux", "arm64")).toBe("yt-dlp_linux_aarch64");
  });

  test("maps macOS to the universal binary", () => {
    expect(ytDlpAssetName("darwin", "arm64")).toBe("yt-dlp_macos");
    expect(ytDlpAssetName("darwin", "x64")).toBe("yt-dlp_macos");
  });

  test("supports Windows and musl binaries", () => {
    expect(ytDlpAssetName("win32", "x64")).toBe("yt-dlp.exe");
    expect(ytDlpAssetName("win32", "arm64")).toBe("yt-dlp_arm64.exe");
    expect(ytDlpAssetName("linux", "x64", true)).toBe("yt-dlp_musllinux");
    expect(ytDlpAssetName("linux", "arm64", true)).toBe("yt-dlp_musllinux_aarch64");
  });

  test("returns null for unsupported platforms and architectures", () => {
    expect(ytDlpAssetName("win32", "ia32")).toBeNull();
    expect(ytDlpAssetName("linux", "ia32")).toBeNull();
  });
});

describe("install hints", () => {
  test("are platform-aware", () => {
    expect(installHintsFor("youtube", "darwin")[0]).toBe("outform install youtube");
    expect(installHintsFor("youtube", "linux")[0]).toBe("outform install youtube");
    expect(installHintsFor("ffmpeg", "linux")[0]).toBe("outform install ffmpeg");
    expect(installHintsFor("whisper", "linux").join("\n")).toContain("libgomp1 libstdc++6");
  });

  test("manual hints never point back at outform itself", () => {
    for (const target of ["youtube", "whisper", "ffmpeg", "claude", "codex"] as const) {
      for (const platform of ["darwin", "linux", "win32"] as const) {
        for (const hint of manualInstallHintsFor(target, platform)) {
          expect(hint.startsWith("outform ")).toBe(false);
        }
      }
    }
  });
});

describe("setup targets", () => {
  test("include ffmpeg and the all alias", () => {
    expect(getSetupTargetLabels()).toEqual(["youtube", "whisper", "ffmpeg", "deno", "claude", "codex", "all"]);
  });
});

describe("formatSetupPlan", () => {
  test("renders download steps with url and destination", () => {
    const plan: SetupPlan = {
      target: "youtube",
      name: "yt-dlp",
      command: "yt-dlp",
      purpose: "Enable YouTube extraction",
      installed: false,
      autoInstallCommand: null,
      steps: [
        {
          kind: "download",
          url: "https://example.com/yt-dlp",
          destination: "/usr/local/bin/yt-dlp",
          executable: true,
          label: "yt-dlp standalone binary",
        },
      ],
      manualHints: ["sudo apt install yt-dlp"],
    };

    const text = formatSetupPlan(plan);
    expect(text).toContain("Automatic install: download yt-dlp standalone binary");
    expect(text).toContain("https://example.com/yt-dlp");
    expect(text).toContain("/usr/local/bin/yt-dlp");
    expect(text).toContain("Manual install options");
    expect(text).toContain("sudo apt install yt-dlp");
  });

  test("renders multi-step plans as a list", () => {
    const plan: SetupPlan = {
      target: "whisper",
      name: "whisper.cpp",
      command: "whisper-cli",
      purpose: "Enable audio transcription fallback for YouTube",
      installed: false,
      autoInstallCommand: null,
      steps: [
        { kind: "command", command: ["brew", "install", "whisper-cpp"] },
        {
          kind: "download",
          url: "https://example.com/model.bin",
          destination: "/home/user/.cache/whisper/ggml-base.en.bin",
          executable: false,
          label: "whisper base.en model (142 MB)",
        },
      ],
      manualHints: ["brew install whisper-cpp"],
    };

    const text = formatSetupPlan(plan);
    expect(text).toContain("- brew install whisper-cpp");
    expect(text).toContain("- download whisper base.en model");
  });
});

describe("describeSetupStep", () => {
  test("joins command steps and describes downloads", () => {
    expect(describeSetupStep({ kind: "command", command: ["brew", "install", "ffmpeg"] })).toBe("brew install ffmpeg");
    expect(
      describeSetupStep({
        kind: "download",
        url: "https://example.com/x",
        destination: "/tmp/x",
        executable: true,
        label: "x binary",
      }),
    ).toBe("download x binary: https://example.com/x → /tmp/x");
  });
});

describe("Homebrew Whisper compatibility", () => {
  test("accepts supported versions and bottle revisions, rejects old or unknown versions", () => {
    for (const version of ["1.9.2", "1.9.4", "1.9.5_1", "1.10.0"]) expect(compatibleWhisperVersion(version)).toBe(true);
    for (const version of ["1.8.2", "1.9.1", "2.0.0", "HEAD", "1.9.2-beta", ""])
      expect(compatibleWhisperVersion(version)).toBe(false);
  });
});
