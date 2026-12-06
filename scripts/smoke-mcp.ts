// Starts `<outform executable> mcp`, as an agent host does, and lists its tools and skills over stdio.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const executable = process.argv[2];
assert(executable, "Usage: bun scripts/smoke-mcp.ts <outform executable>");
const client = new Client({ name: "outform-smoke", version: "1.0.0" });
await client.connect(new StdioClientTransport({ command: resolve(executable), args: ["mcp"], stderr: "inherit" }));
try {
  const { tools } = await client.listTools();
  // Each tool lists its inputs, strictly: the schemas outform lists rest on the SDK at its exact pin.
  assert.deepEqual(
    tools.map((tool) => [
      tool.name,
      Object.keys(tool.inputSchema.properties ?? {}),
      tool.inputSchema.additionalProperties,
    ]),
    [
      ["outform_extract", ["source", "format", "lang", "offset"], false],
      ["outform_download", ["url", "directory", "audio", "preview", "resolution", "maxItems"], false],
      ["outform_feedback", ["category", "subject", "message"], false],
    ],
  );
  const { skills } = await new SkillsClient(client).list();
  assert.deepEqual(
    skills.map((skill) => skill.uri),
    ["skill://outform-feedback/SKILL.md", "skill://outform/SKILL.md"],
  );
  process.stderr.write(
    `outform mcp ${client.getServerVersion()?.version}: ${tools.length} tools, ${skills.length} skills\n`,
  );
} finally {
  await client.close();
}
