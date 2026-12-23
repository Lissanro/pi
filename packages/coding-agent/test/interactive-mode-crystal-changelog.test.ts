import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { VERSION } from "../src/config.ts";
import { InMemorySettingsStorage, SettingsManager } from "../src/core/settings-manager.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";

type ChangelogContext = {
	session: { state: { messages: unknown[] } };
	settingsManager: SettingsManager;
	getCrystalChangelogForDisplay(lastVersion: string): string | undefined;
};

const prototype = InteractiveMode.prototype as unknown as {
	getChangelogForDisplay(this: ChangelogContext): string | undefined;
	getCrystalChangelogForDisplay(lastVersion: string): string | undefined;
};

function bumpPatch(version: string): string {
	const [major, minor, patch] = version.split(".").map(Number);
	return `${major}.${minor}.${patch + 1}`;
}

describe("getChangelogForDisplay with the crystal changelog", () => {
	let dir: string;
	let settingsManager: SettingsManager;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-crystal-display-"));
		settingsManager = SettingsManager.fromStorage(new InMemorySettingsStorage());
		vi.stubEnv("PI_PACKAGE_DIR", dir);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(dir, { recursive: true, force: true });
	});

	const writeChangelogs = (native: string, crystal: string) => {
		writeFileSync(join(dir, "CHANGELOG.md"), native);
		writeFileSync(join(dir, "CRYSTAL-CHANGELOG.md"), crystal);
	};

	const context = (): ChangelogContext => ({
		session: { state: { messages: [] } },
		settingsManager,
		getCrystalChangelogForDisplay: prototype.getCrystalChangelogForDisplay,
	});

	test("appends crystal era entries after the native entries and records the version", () => {
		settingsManager.setLastChangelogVersion("0.0.1");
		writeChangelogs(
			["# Changelog", "", `## [${VERSION}]`, "", "- native feature", ""].join("\n"),
			[
				"# Pi Crystal changelog",
				"",
				"## [Unreleased]",
				"",
				"- unreleased crystal fix",
				"",
				`## [${VERSION}]`,
				"",
				"- crystal feature",
				"",
			].join("\n"),
		);

		const markdown = prototype.getChangelogForDisplay.call(context());

		expect(markdown).toContain("- native feature");
		expect(markdown).toContain("## Pi Crystal");
		expect(markdown).toContain("- crystal feature");
		expect(markdown).not.toContain("- unreleased crystal fix");
		expect(settingsManager.getLastChangelogVersion()).toBe(VERSION);
	});

	test("shows crystal entries alone when the native changelog has nothing new", () => {
		settingsManager.setLastChangelogVersion(VERSION);
		writeChangelogs(
			["# Changelog", "", `## [${VERSION}]`, "", "- native feature", ""].join("\n"),
			[`## [${bumpPatch(VERSION)}]`, "", "- crystal-only change", ""].join("\n"),
		);

		const markdown = prototype.getChangelogForDisplay.call(context());

		expect(markdown?.startsWith("## Pi Crystal")).toBe(true);
		expect(markdown).toContain("- crystal-only change");
		expect(markdown).not.toContain("- native feature");
		expect(settingsManager.getLastChangelogVersion()).toBe(VERSION);
	});

	test("records the version without showing notes on a fresh install", () => {
		writeChangelogs(
			["# Changelog", "", `## [${VERSION}]`, "", "- native feature", ""].join("\n"),
			[`## [${VERSION}]`, "", "- crystal feature", ""].join("\n"),
		);

		const markdown = prototype.getChangelogForDisplay.call(context());

		expect(markdown).toBeUndefined();
		expect(settingsManager.getLastChangelogVersion()).toBe(VERSION);
	});

	test("skips changelogs for resumed sessions", () => {
		settingsManager.setLastChangelogVersion("0.0.1");
		writeChangelogs(
			["# Changelog", "", `## [${VERSION}]`, "", "- native feature", ""].join("\n"),
			[`## [${VERSION}]`, "", "- crystal feature", ""].join("\n"),
		);

		const markdown = prototype.getChangelogForDisplay.call({
			session: { state: { messages: [{ role: "user" }] } },
			settingsManager,
			getCrystalChangelogForDisplay: prototype.getCrystalChangelogForDisplay,
		});

		expect(markdown).toBeUndefined();
		expect(settingsManager.getLastChangelogVersion()).toBe("0.0.1");
	});
});
