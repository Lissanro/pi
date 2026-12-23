import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import {
	type ChangelogEntry,
	getNewEntries,
	normalizeChangelogLinks,
	parseChangelog,
	parseCrystalChangelog,
} from "../src/utils/changelog.ts";

const entry: ChangelogEntry = {
	major: 0,
	minor: 79,
	patch: 0,
	content: "",
};

describe("normalizeChangelogLinks", () => {
	test("rewrites package-relative changelog links to tag-pinned GitHub source links", () => {
		const markdown = [
			"[Project Trust](README.md#project-trust)",
			"[Extensions](docs/extensions.md#project_trust)",
			"[Examples](examples/extensions/)",
			"[Root README](../../README.md#supply-chain-hardening)",
		].join("\n");

		expect(normalizeChangelogLinks(markdown, entry)).toBe(
			[
				"[Project Trust](https://github.com/earendil-works/pi/blob/v0.79.0/packages/coding-agent/README.md#project-trust)",
				"[Extensions](https://github.com/earendil-works/pi/blob/v0.79.0/packages/coding-agent/docs/extensions.md#project_trust)",
				"[Examples](https://github.com/earendil-works/pi/tree/v0.79.0/packages/coding-agent/examples/extensions/)",
				"[Root README](https://github.com/earendil-works/pi/blob/v0.79.0/README.md#supply-chain-hardening)",
			].join("\n"),
		);
	});

	test("canonicalizes old repository URLs without changing external links", () => {
		const markdown = [
			"[#5167](https://github.com/earendil-works/pi-mono/pull/5167)",
			"[#4163](https://github.com/badlogic/pi-mono/issues/4163)",
			"[Agent README](https://github.com/badlogic/pi-mono/blob/main/packages/agent/README.md)",
			"[External](https://example.com/docs)",
			"[Local anchor](#settings)",
		].join("\n");

		expect(normalizeChangelogLinks(markdown, "0.79.0")).toBe(
			[
				"[#5167](https://github.com/earendil-works/pi/pull/5167)",
				"[#4163](https://github.com/earendil-works/pi/issues/4163)",
				"[Agent README](https://github.com/earendil-works/pi/blob/v0.79.0/packages/agent/README.md)",
				"[External](https://example.com/docs)",
				"[Local anchor](#settings)",
			].join("\n"),
		);
	});
});

describe("getNewEntries", () => {
	const entries: ChangelogEntry[] = [
		{ major: 0, minor: 1, patch: 5, content: "0.1.5" },
		{ major: 0, minor: 1, patch: 4, content: "0.1.4" },
	];
	const newContent = (lastVersion: string) => getNewEntries(entries, lastVersion)?.map((e) => e.content);

	// #11703
	test("ignores prerelease and build suffixes of the last seen version", () => {
		expect(newContent("0.1.5-20261020.7")).toEqual([]);
		expect(newContent("0.1.5+build.3")).toEqual([]);
		expect(newContent("0.1.4-beta.1")).toEqual(["0.1.5"]);
	});

	test("compares release versions numerically", () => {
		expect(newContent("0.1.5")).toEqual([]);
		expect(newContent("0.1.3")).toEqual(["0.1.5", "0.1.4"]);
		expect(getNewEntries([{ major: 0, minor: 10, patch: 0, content: "0.10.0" }], "0.9.0")?.length).toBe(1);
	});

	test("returns undefined for a last seen version without major.minor.patch", () => {
		expect(newContent("latest")).toBeUndefined();
		expect(newContent("0.1")).toBeUndefined();
		expect(newContent("")).toBeUndefined();
	});
});

describe("parseCrystalChangelog", () => {
	const CRYSTAL = [
		"# Pi Crystal changelog",
		"",
		"Intro paragraph.",
		"",
		"- A maintenance rule bullet that must not leak into any era.",
		"",
		"Base: upstream 1.11.0",
		"",
		"## [Unreleased]",
		"",
		"### packages/coding-agent",
		"",
		"#### Fixed",
		"",
		"- unreleased fix",
		"",
		"## [1.11.0]",
		"",
		"### packages/agent",
		"",
		"#### Fixed",
		"",
		"- agent fix",
		"",
		"## [1.2.0]",
		"",
		"### packages/coding-agent",
		"",
		"#### Added",
		"",
		"- old feature",
		"",
	].join("\n");

	test("parses eras and the [Unreleased] block, skipping content outside eras", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-crystal-changelog-"));
		try {
			writeFileSync(join(dir, "CRYSTAL-CHANGELOG.md"), CRYSTAL);
			const entries = parseCrystalChangelog(join(dir, "CRYSTAL-CHANGELOG.md"));
			expect(entries).toHaveLength(3);
			expect(entries[0].version).toBeNull();
			expect(entries[0].content).toContain("- unreleased fix");
			expect(entries[0].content).not.toContain("maintenance rule");
			expect(entries[0].content).not.toContain("Intro paragraph");
			expect(entries[1].version).toEqual({ major: 1, minor: 11, patch: 0 });
			expect(entries[1].content).toContain("- agent fix");
			expect(entries[2].version).toEqual({ major: 1, minor: 2, patch: 0 });
			expect(entries[2].content).toContain("- old feature");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("skips an era with no entry lines beyond its header", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-crystal-changelog-"));
		try {
			writeFileSync(
				join(dir, "CRYSTAL-CHANGELOG.md"),
				["## [Unreleased]", "## [1.3.0]", "", "- entry", ""].join("\n"),
			);
			const entries = parseCrystalChangelog(join(dir, "CRYSTAL-CHANGELOG.md"));
			expect(entries).toHaveLength(1);
			expect(entries[0].version).toEqual({ major: 1, minor: 3, patch: 0 });
			expect(entries[0].content).toBe("- entry");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("returns no entries for a missing file without printing", () => {
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			expect(parseCrystalChangelog(join(tmpdir(), "does-not-exist", "CRYSTAL-CHANGELOG.md"))).toEqual([]);
			expect(consoleError).not.toHaveBeenCalled();
		} finally {
			consoleError.mockRestore();
		}
	});
});

describe("parseChangelog", () => {
	// Runs in the TUI (startup notes, /changelog), where a direct write draws over the screen (#11264).
	test("returns no entries for an unreadable changelog without printing", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-changelog-"));
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			// A directory exists but cannot be read as a file (EISDIR).
			expect(parseChangelog(dir)).toEqual([]);
			expect(consoleError).not.toHaveBeenCalled();
		} finally {
			consoleError.mockRestore();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
