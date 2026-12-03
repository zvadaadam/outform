import { describe, expect, test } from "bun:test";
import { progressReporter } from "../../src/utils/log";

describe("download progress lines", () => {
  test("come at most once a second, in whole percent that never decreases", () => {
    let now = 0;
    const lines: [string, unknown][] = [];
    const logger = { progress: (line: string, position: unknown) => lines.push([line, position]) };
    const report = progressReporter("Downloading video 2/3...", { item: 2, items: 3 }, logger, () => now);
    report(0.2); // too soon after the step started
    now = 999;
    report(0.3);
    now = 1000;
    report(0.357);
    now = 1500;
    report(0.6); // too soon after the previous line
    now = 2600;
    report(0.3); // lower than the last line
    now = 2700;
    report(0.61);
    now = 4000;
    report(1.2);
    // Each line carries its position as data.
    expect(lines).toEqual([
      ["Downloading video 2/3... 35%", { item: 2, items: 3, percent: 35 }],
      ["Downloading video 2/3... 61%", { item: 2, items: 3, percent: 61 }],
      ["Downloading video 2/3... 100%", { item: 2, items: 3, percent: 100 }],
    ]);
  });
});
