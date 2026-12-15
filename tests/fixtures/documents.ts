import { afterAll, spyOn } from "bun:test";

/** The smallest one-page PDF with `text` on it, with a correct cross-reference table. */
export function pdf(text: string) {
  const lines = text
    .split("\n")
    .map((line) => `(${line}) Tj T*`)
    .join("\n");
  const stream = `BT /F1 11 Tf 60 744 Td 16 TL ${lines} ET`;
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

/** Serve real HTTP responses to both the test process and the CLI children without using the internet. */
export function serveDocuments() {
  const title = "Notes from the garden";
  const article = `<html><head><title>${title}</title><script>window.noise = 1</script></head>
    <body><div class="page"><article><h1>${title}</h1>
    ${Array.from(
      { length: 10 },
      (_, i) =>
        `<p>Week ${i + 1}. We planted <span>beans and carrots</span> in the community garden.
      Our <a href="/schedule">watering schedule</a> keeps the soil damp while seeds sprout.
      Volunteers keep a record of how many new leaves appear each morning.</p>`,
    ).join("")}</article></div></body></html>`;
  const document = pdf(
    Array.from(
      { length: 15 },
      (_, i) => `Week ${i + 1}. The gardeners checked the seedlings and watered the raised beds.`,
    ).join("\n"),
  );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      switch (new URL(request.url).pathname) {
        case "/article":
          return new Response(article, { headers: { "content-type": "text/html" } });
        case "/notes.pdf":
        case "/notes":
          return new Response(document, { headers: { "content-type": "application/pdf" } });
        default:
          return new Response("Not found", { status: 404 });
      }
    },
  });
  afterAll(() => server.stop(true));
  const { origin } = server.url;
  return {
    article: origin + "/article",
    pdf: origin + "/notes.pdf",
    extensionless: origin + "/notes",
    missing: origin + "/missing",
  };
}

/** Exercise hostname error messages without a DNS lookup. */
export async function withoutDns(check: () => Promise<void>) {
  const fetch = spyOn(globalThis, "fetch").mockRejectedValue(new Error("getaddrinfo ENOTFOUND"));
  try {
    await check();
  } finally {
    fetch.mockRestore();
  }
}
