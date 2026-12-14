import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	BLOAT_THRESHOLD_CHARS,
	compactText,
	isUnboundedScanCommand,
	runBatchSearch,
	runMultiEdit,
	runQuickOutline,
	runReadSlices,
} from "../extensions/pi-fast/core.ts";

const extPath = fileURLToPath(new URL("../extensions/pi-fast/index.ts", import.meta.url));

function resolveLocalPiRoot(): string | null {
	const installDir = path.join(os.homedir(), ".pi/agent/install");
	const versionFile = path.join(installDir, "current-version");
	if (!fs.existsSync(versionFile)) return null;
	const ver = fs.readFileSync(versionFile, "utf8").trim();
	const candidate = path.join(installDir, "releases", ver, "node_modules/@earendil-works/pi-coding-agent");
	return fs.existsSync(candidate) ? candidate : null;
}

test("pi-fast core & loader suite", async (t) => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fast-test-"));

	try {
		fs.writeFileSync(
			path.join(tmp, "UserService.java"),
			[
				"package com.example;",
				"public class UserService {",
				"  public User findUser(String id) {",
				"    return repo.findById(id);",
				"  }",
				"  private void helper() {}",
				"}",
			].join("\n"),
		);
		fs.writeFileSync(
			path.join(tmp, "app.ts"),
			[
				"export interface Config { port: number; }",
				"export async function startServer(cfg: Config) {",
				"  return cfg.port;",
				"}",
				"const helperArrow = (x: number) => x + 1;",
			].join("\n"),
		);

		await t.test("batch_search runs parallel text/symbol/glob and blocks write git", async () => {
			const sub = path.join(tmp, "sub");
			fs.mkdirSync(sub);
			fs.writeFileSync(path.join(sub, "OnlyInSub.java"), "class OnlyInSub {}\n");
			const res = await runBatchSearch(tmp, [
				{ type: "text", pattern: "findById" },
				{ type: "symbol", pattern: "startServer" },
				{ type: "glob", pattern: "*.java", path: "sub" },
				{ type: "git", pattern: "push origin main" },
			]);
			assert.match(res.text, /repo\.findById/);
			assert.match(res.text, /function startServer/);
			const globSection = res.text.split("### [3] glob:")[1]?.split("### [4]")[0] ?? "";
			assert.match(globSection, /OnlyInSub\.java/);
			assert.ok(!globSection.includes("UserService.java"), "glob with path=sub must not leak parent files");
			assert.match(res.text, /\[blocked\] Only read-only git subcommands/);
		});

		await t.test("quick_outline extracts symbols for Java and TS", async () => {
			const res = await runQuickOutline({
				cwd: tmp,
				paths: ["UserService.java", "app.ts"],
				mode: "skeleton",
			});
			assert.match(res.text, /UserService\.java \(7 lines/);
			assert.match(res.text, /L2: public class UserService/);
			assert.match(res.text, /L3: public User findUser\(String id\)/);
			assert.match(res.text, /L2: export async function startServer/);
		});

		await t.test("read_slices reads multiple file ranges cleanly", async () => {
			const res = await runReadSlices(tmp, [
				{ path: "UserService.java", ranges: [[2, 4]] },
				{ path: "app.ts", ranges: [[1, 2]] },
			]);
			assert.match(res.text, /UserService\.java:L2-4/);
			assert.match(res.text, /3:   public User findUser/);
			assert.match(res.text, /app\.ts:L1-2/);
		});

		await t.test("multi_edit validates atomically and gives nearest line hint on miss", async () => {
			const bad = await runMultiEdit(tmp, [
				{ path: "app.ts", hunks: [{ oldText: "port: number", newText: "port: string" }] },
				{ path: "UserService.java", hunks: [{ oldText: "return repo.findById(id);\nWRONG_LINE", newText: "x" }] },
			]);
			assert.equal(bad.applied, 0);
			assert.match(bad.summary, /nearest match.*line 4/);
			assert.match(fs.readFileSync(path.join(tmp, "app.ts"), "utf8"), /port: number/);

			const good = await runMultiEdit(tmp, [
				{ path: "app.ts", hunks: [{ oldText: "port: number", newText: "port: string" }] },
				{ path: "app.ts", hunks: [{ oldText: "cfg: Config", newText: "cfg: Readonly<Config>" }] },
				{ path: "UserService.java", hunks: [{ oldText: "return repo.findById(id);", newText: "return repo.getOne(id);" }] },
			]);
			assert.equal(good.applied, 2);
			assert.equal(good.totalHunks, 3);
			const appText = fs.readFileSync(path.join(tmp, "app.ts"), "utf8");
			assert.match(appText, /port: string/);
			assert.match(appText, /Readonly<Config>/);
			assert.match(fs.readFileSync(path.join(tmp, "UserService.java"), "utf8"), /getOne/);
		});

		await t.test("compactText preserves head and tail and writes 0600 spill file", () => {
			const big = "HEAD_LINE\n" + "x".repeat(20000) + "\nTAIL_LINE";
			const c = compactText(big, 2000, "pi-fast-test-spill");
			assert.equal(c.truncated, true);
			assert.ok(c.spillPath && fs.existsSync(c.spillPath));
			assert.equal(fs.statSync(c.spillPath).mode & 0o777, 0o600);
			assert.match(c.text, /^HEAD_LINE/);
			assert.match(c.text, /TAIL_LINE$/);
			fs.unlinkSync(c.spillPath);
		});

		await t.test("isUnboundedScanCommand blocks unbounded scans and allows bounded find", () => {
			assert.equal(isUnboundedScanCommand("grep -rn foo src"), true);
			assert.equal(isUnboundedScanCommand("ls -laR ."), true);
			assert.equal(isUnboundedScanCommand("find / -name foo"), true);
			assert.equal(isUnboundedScanCommand("find . -name foo"), true);
			assert.equal(isUnboundedScanCommand("find . -maxdepth 2 -name foo"), false);
		});

		await t.test("loads cleanly via real Pi DefaultResourceLoader and skips nested codemode hooks", async (sub) => {
			const piRoot = resolveLocalPiRoot();
			if (!piRoot) {
				sub.skip("pi-coding-agent not installed locally");
				return;
			}
			const { DefaultResourceLoader, SettingsManager } = await import(pathToFileURL(path.join(piRoot, "dist/index.js")));
			const resourceLoader = new DefaultResourceLoader({
				cwd: tmp,
				agentDir: tmp,
				settingsManager: SettingsManager.inMemory({ defaultProjectTrust: "always" }),
				noExtensions: true,
				noSkills: true,
				noThemes: true,
				additionalExtensionPaths: [extPath],
			});
			await resourceLoader.reload();
			const loaded = resourceLoader.getExtensions();
			assert.equal(loaded.errors.length, 0, JSON.stringify(loaded.errors));
			const ext = loaded.extensions.find((e: { path: string }) => path.resolve(e.path) === path.resolve(extPath));
			assert.ok(ext, "pi-fast extension not loaded");
			for (const toolName of ["batch_search", "quick_outline", "read_slices", "multi_edit"]) {
				assert.ok(ext.tools.has(toolName), `missing tool ${toolName}`);
			}
			assert.ok(!ext.tools.has("batch_exec"), "batch_exec should not be registered");

			const onToolCall = ext.handlers.get("tool_call")?.[0];
			const onToolResult = ext.handlers.get("tool_result")?.[0];
			assert.ok(onToolCall && onToolResult, "missing tool_call/tool_result handlers");
			const ctx = { cwd: tmp };

			const hugeOut = "A".repeat(BLOAT_THRESHOLD_CHARS + 500);
			const nestedBashRes = await onToolResult(
				{
					type: "tool_result",
					toolCallId: "b1",
					parentToolCallId: "cm-1",
					toolName: "bash",
					input: { command: "echo" },
					content: [{ type: "text", text: hugeOut }],
					isError: false,
				},
				ctx,
			);
			assert.equal(nestedBashRes, undefined);

			const directBashRes = await onToolResult(
				{
					type: "tool_result",
					toolCallId: "b2",
					toolName: "bash",
					input: { command: "echo" },
					content: [{ type: "text", text: hugeOut }],
					isError: false,
				},
				ctx,
			);
			assert.ok(directBashRes && directBashRes.content[0].text.includes("full output saved to "));
			const spillMatch = directBashRes.content[0].text.match(/full output saved to ([^\]]+)/);
			if (spillMatch && fs.existsSync(spillMatch[1])) fs.unlinkSync(spillMatch[1]);

			const bigFile = path.join(tmp, "big.txt");
			const bigText = "line-content\n".repeat(200);
			fs.writeFileSync(bigFile, bigText);

			await onToolCall({ type: "tool_call", toolCallId: "r1", toolName: "read", input: { path: "big.txt" } }, ctx);
			assert.equal(
				await onToolResult(
					{
						type: "tool_result",
						toolCallId: "r1",
						toolName: "read",
						input: { path: "big.txt" },
						content: [{ type: "text", text: bigText }],
						isError: false,
					},
					ctx,
				),
				undefined,
			);

			await onToolCall(
				{ type: "tool_call", toolCallId: "r2", parentToolCallId: "cm-1", toolName: "read", input: { path: "big.txt" } },
				ctx,
			);
			assert.equal(
				await onToolResult(
					{
						type: "tool_result",
						toolCallId: "r2",
						parentToolCallId: "cm-1",
						toolName: "read",
						input: { path: "big.txt" },
						content: [{ type: "text", text: bigText }],
						isError: false,
					},
					ctx,
				),
				undefined,
			);

			await onToolCall({ type: "tool_call", toolCallId: "r3", toolName: "read", input: { path: "big.txt" } }, ctx);
			const dedupedRes = await onToolResult(
				{
					type: "tool_result",
					toolCallId: "r3",
					toolName: "read",
					input: { path: "big.txt" },
					content: [{ type: "text", text: bigText }],
					isError: false,
				},
				ctx,
			);
			assert.ok(dedupedRes && dedupedRes.content[0].text.includes("[pi-fast] Unchanged since turn"));
		});
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});
