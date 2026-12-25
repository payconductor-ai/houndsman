import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAKI_THINKING, makiConfigEnv } from "../core/hunt/maki-config";

test("o maki do houndsman usa pasta própria, com o raciocínio ligado", () => {
	const home = mkdtempSync(join(tmpdir(), "houndsman-maki-"));
	try {
		const [root] = Object.values(makiConfigEnv(home));
		expect(root).toBe(join(home, "maki-config"));
		const config = readFileSync(
			join(home, "maki-config", "maki", "init.lua"),
			"utf8",
		);
		expect(config).toContain(`always_thinking = "${MAKI_THINKING}"`);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
