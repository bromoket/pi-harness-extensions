import { expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { quotaReportComponent } from "./quota-report.ts";
import { visibleWidth } from "@earendil-works/pi-tui";
const host = process.env.PI_TEST_HOST_ROOT ?? join(homedir(), ".bun/install/global/node_modules/@earendil-works/pi-coding-agent");
const { getThemeByName } = await import(pathToFileURL(join(host, "dist/modes/interactive/theme/theme.js")).href);
test("actual Pi themes render every quota threshold, including Atelier's caution range", () => {
    const now = Date.now();
    for (const name of ["dark", "light"]) {
        const theme = getThemeByName(name); expect(theme).toBeDefined();
        for (const usedPct of [0, 49.9, 50, 62, 74.9, 75, 89.9, 90, 100]) {
            const component = quotaReportComponent({ quotas: [{ provider: "chatgpt", label: "ChatGPT", fetchedAt: now,
                windows: [{ id: "5h", label: "5h", usedPct, resetAt: now / 1000 + 3600 }] }], schedules: [], nowMs: now }, theme);
            for (const width of [28, 80, 120]) {
                const lines = component.render(width);
                expect(lines.every(line => visibleWidth(line) <= width)).toBe(true);
            }
        }
    }
});
