import { describe, test, expect } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extract } from "../src/api";

const NO_TOOLS_ENV = { PATH: "/tmp/outform-no-tools" };
const NO_CAPABILITIES_ENV = {
  PATH: "/tmp/outform-no-tools",
  ANTHROPIC_API_KEY: "",
  OPENAI_API_KEY: "",
};

function runEval(script: string, envOverrides: Record<string, string | undefined> = {}) {
  return Bun.spawn([process.execPath, "-e", script], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, NO_COLOR: "1", OUTFORM_TOOLS_DIR: "/tmp/outform-no-tools", ...envOverrides },
  });
}

async function collect(proc: ReturnType<typeof Bun.spawn>) {
  const stdout = await new Response(proc.stdout as ReadableStream).text();
  const stderr = await new Response(proc.stderr as ReadableStream).text();
  const exitCode = await proc.exited;
  return { stdout, stderr, exitCode };
}

/** The smallest one-page PDF with `text` on it, with a correct cross-reference table. */
function pdf(text: string) {
  const stream = `BT /F1 24 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = body.length;
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  body += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  return body + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

describe("JS API", () => {
  test("extracts a readable Reddit text post without media tools", async () => {
    const html = `<html><head><title>Community garden discussion</title></head><body><article><h1>Community garden discussion</h1>${Array.from({ length: 8 }, (_, i) => `<p>Garden note ${i}: We planted carrots and beans in the community garden. The beds need water every morning, and volunteers are sharing advice about soil preparation and the next harvest.</p>`).join("")}</article></body></html>`;
    const script = `
      import { extract, inspect } from "./src/index.ts";
      globalThis.fetch = async () => new Response(${JSON.stringify(html)}, {headers:{"content-type":"text/html"}});
      const url = "https://old.reddit.com/r/gardening/comments/abc/community_garden/";
      console.log(JSON.stringify({inspection:await inspect(url),result:await extract(url)}));
    `;
    const { stdout, stderr, exitCode } = await collect(runEval(script, NO_CAPABILITIES_ENV));
    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
    const { inspection, result } = JSON.parse(stdout);
    expect(inspection.ready).toBe(true);
    expect(result.type).toBe("web");
    expect(result.markdown).toContain("We planted carrots and beans");
    expect(result.issues).toEqual([]);
  });

  test("extract() with publicOnly refuses a local link without a request; without it, reads it", async () => {
    // A local page that counts what reaches it.
    let requests = 0;
    const server = createServer((_request, response) => {
      requests++;
      response
        .writeHead(200, { "content-type": "text/html" })
        .end(
          "<html><head><title>Local page</title></head><body><article><p>Served on this machine.</p></article></body></html>",
        );
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/page`;
    try {
      await expect(extract(url, { publicOnly: true })).rejects.toThrow("private or reserved network address");
      expect(requests).toBe(0);
      // Without the flag, as for the CLI, the same link is read.
      const result = await extract(url);
      expect(result.type).toBe("web");
      expect(result.markdown).toContain("Served on this machine.");
      expect(requests).toBeGreaterThan(0);
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  test("extract() cancelled before its readiness check rejects as cancelled, without a request", async () => {
    // A local page that counts what reaches it.
    let requests = 0;
    const server = createServer((_request, response) => {
      requests++;
      response.writeHead(200, { "content-type": "text/html" }).end("<html><body><p>Local.</p></body></html>");
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/page`;
    const signal = AbortSignal.abort();
    try {
      await expect(extract(url, { signal })).rejects.toMatchObject({
        code: "EXTRACTION_FAILED",
        message: "Extraction cancelled.",
      });
      expect(requests).toBe(0);
      // A source that is not ready also rejects as cancelled, not with its own issue.
      await expect(extract("not a link or a file", { signal })).rejects.toThrow("Extraction cancelled.");
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  test("extract() cancelled while a PDF's text is extracted rejects as cancelled", async () => {
    const root = await mkdtemp(join(tmpdir(), "outform-pdf-cancel-"));
    try {
      const file = join(root, "small.pdf");
      await writeFile(file, pdf("Hello from a small PDF"));
      // The logger cancels at the line logged just before parsing.
      const controller = new AbortController();
      const logger = {
        progress: (message: string) => {
          if (message === "Extracting text from PDF...") controller.abort();
        },
      };
      await expect(extract(file, { signal: controller.signal, logger })).rejects.toMatchObject({
        message: "Extraction cancelled.",
      });
      // Without a cancel the same file is read.
      expect((await extract(file)).text).toContain("Hello from a small PDF");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("extract() returns an agent-friendly result and stays quiet by default", async () => {
    const script = `
      import { extract } from "./src/index.ts";

      const result = await extract("https://paulgraham.com/superlinear.html");

      console.log(JSON.stringify({
        type: result.type,
        title: result.title,
        source: result.source,
        issues: result.issues,
        hasMarkdown: result.markdown.includes("## Content"),
        hasText: result.text.includes("Source:"),
        jsonType: result.json.type,
      }));
    `;

    const { stdout, stderr, exitCode } = await collect(runEval(script));
    expect(exitCode).toBe(0);
    expect(stderr).not.toContain("Fetching page");
    expect(stderr).not.toContain("Parsing article content");

    const parsed = JSON.parse(stdout);
    expect(parsed.type).toBe("web");
    expect(parsed.title.length).toBeGreaterThan(0);
    expect(parsed.source).toBe("https://paulgraham.com/superlinear.html");
    expect(parsed.issues).toEqual([]);
    expect(parsed.hasMarkdown).toBe(true);
    expect(parsed.hasText).toBe(true);
    expect(parsed.jsonType).toBe("web");
  });

  test("extract() can emit CLI-style progress when a logger is provided", async () => {
    const script = `
      import { extract, createStderrLogger } from "./src/index.ts";

      await extract("https://paulgraham.com/superlinear.html", {
        logger: createStderrLogger(),
      });
    `;

    const { stderr, exitCode } = await collect(runEval(script));
    expect(exitCode).toBe(0);
    expect(stderr).toContain("Fetching page");
  });

  test("inspect() reflects actual optional chapter capability when not requested", async () => {
    const script = `
      import { inspect } from "./src/index.ts";

      const result = await inspect("https://example.com");
      console.log(JSON.stringify({
        ready: result.ready,
        requested: result.capabilities.aiChapters.requested,
        available: result.capabilities.aiChapters.available,
        providers: result.capabilities.aiChapters.providers,
      }));
    `;

    const { stdout, exitCode } = await collect(runEval(script, NO_CAPABILITIES_ENV));
    expect(exitCode).toBe(0);

    const parsed = JSON.parse(stdout);
    expect(parsed.ready).toBe(true);
    expect(parsed.requested).toBe(false);
    expect(parsed.available).toBe(false);
    expect(parsed.providers).toEqual([]);
  });

  test("inspect() reports missing YouTube dependency with setup hints", async () => {
    const script = `
      import { inspect } from "./src/index.ts";

      const result = await inspect("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
      console.log(JSON.stringify(result));
    `;

    const { stdout, exitCode } = await collect(runEval(script, NO_TOOLS_ENV));
    expect(exitCode).toBe(0);

    const parsed = JSON.parse(stdout);
    expect(parsed.type).toBe("youtube");
    expect(parsed.ready).toBe(false);
    expect(parsed.issues[0].code).toBe("MISSING_DEPENDENCY");
    expect(parsed.issues[0].setupCommand).toBe("outform install youtube");
  });

  test("extract() throws a typed error for missing YouTube dependency", async () => {
    const script = `
      import { extract, OutformError } from "./src/index.ts";

      try {
        await extract("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
        console.log(JSON.stringify({ ok: true }));
      } catch (error) {
        if (error instanceof OutformError) {
          console.log(JSON.stringify({
            ok: false,
            code: error.code,
            setupCommand: error.issue.setupCommand,
            dependency: error.issue.dependency,
          }));
        } else {
          throw error;
        }
      }
    `;

    const { stdout, exitCode } = await collect(runEval(script, NO_TOOLS_ENV));
    expect(exitCode).toBe(0);

    const parsed = JSON.parse(stdout);
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe("MISSING_DEPENDENCY");
    expect(parsed.setupCommand).toBe("outform install youtube");
    expect(parsed.dependency).toBe("yt-dlp");
  });

  test("render() formats the shared result as md, txt, or json", async () => {
    const script = `
      import { extract, render } from "./src/index.ts";

      const result = await extract("https://paulgraham.com/superlinear.html");

      console.log(JSON.stringify({
        mdHasContent: render(result, "md").includes("## Content"),
        txtHasSource: render(result, "txt").includes("Source: https://paulgraham.com/superlinear.html"),
        jsonType: JSON.parse(render(result, "json")).type,
      }));
    `;

    const { stdout, exitCode } = await collect(runEval(script));
    expect(exitCode).toBe(0);

    const parsed = JSON.parse(stdout);
    expect(parsed.mdHasContent).toBe(true);
    expect(parsed.txtHasSource).toBe(true);
    expect(parsed.jsonType).toBe("web");
  });

  test("probeEnvironment() and getInstallPlan() are available from the JS API", async () => {
    const script = `
      import { probeEnvironment, getInstallPlan } from "./src/index.ts";

      const environment = await probeEnvironment();
      const installPlan = await getInstallPlan("youtube");

      console.log(JSON.stringify({
        hasPlatform: Boolean(environment.platform),
        hasCapabilities: Boolean(environment.capabilities.youtube && environment.capabilities.aiChapters),
        setupTarget: installPlan.target,
        setupName: installPlan.name,
      }));
    `;

    const { stdout, exitCode } = await collect(runEval(script));
    expect(exitCode).toBe(0);

    const parsed = JSON.parse(stdout);
    expect(parsed.hasPlatform).toBe(true);
    expect(parsed.hasCapabilities).toBe(true);
    expect(parsed.setupTarget).toBe("youtube");
    expect(parsed.setupName).toBe("yt-dlp");
  });
});
