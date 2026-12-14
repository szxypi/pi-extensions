/**
 * pi-fast: high-throughput batched search/outline/slice/edit tools and
 * runtime context-hygiene guards for pi.
 */
import fs from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	BLOAT_THRESHOLD_CHARS,
	compactText,
	isUnboundedScanCommand,
	resolveSafePath,
	runBatchSearch,
	runMultiEdit,
	runQuickOutline,
	runReadSlices,
} from "./core.ts";

interface CachedRead {
	mtimeMs: number;
	size: number;
	chars: number;
	turn: number;
}

export default function piFast(pi: ExtensionAPI): void {
	if (process.env.PI_FAST === "0") return;
	const readCache = new Map<string, CachedRead>();
	const pendingReadMeta = new Map<string, { pathKey: string; realPath: string; mtimeMs: number; size: number }>();
	let turnCounter = 0;
	let stats = {
		batchSearchCalls: 0,
		outlineCalls: 0,
		sliceCalls: 0,
		multiEditCalls: 0,
		dedupedReads: 0,
		charsSavedByDedup: 0,
		compactedOutputs: 0,
		charsSavedByCompaction: 0,
	};

	const resetSessionState = () => {
		readCache.clear();
		pendingReadMeta.clear();
		turnCounter = 0;
	};

	const invalidatePath = (cwd: string, targetPath?: string) => {
		if (!targetPath) return;
		const resolved = resolveSafePath(cwd, targetPath);
		let real = resolved;
		try {
			real = fs.realpathSync(resolved);
		} catch {
			// File may not exist yet or was removed.
		}
		for (const key of readCache.keys()) {
			if (key.startsWith(`${real}:`) || key.startsWith(`${resolved}:`)) {
				readCache.delete(key);
			}
		}
	};

	pi.on("session_start", resetSessionState);
	pi.on("session_tree", resetSessionState);
	pi.on("session_compact", () => {
		readCache.clear();
		pendingReadMeta.clear();
	});

	pi.on("turn_start", () => {
		turnCounter++;
	});

	pi.registerTool({
		name: "batch_search",
		label: "Batch Search",
		executionMode: "parallel",
		description:
			"Run up to 20 parallel text, regex, symbol (definition-first), glob, or read-only git queries in one call. Prefer this over multiple bash rg/fd/git calls.",
		promptSnippet: "Pack multiple code searches, symbol lookups, file globs, and read-only git checks into one batch_search call.",
		promptGuidelines: [
			"Use batch_search for simple parallel rg/fd/read-only git lookups. When you need to chain calls, run multiple shell commands in parallel, or filter/aggregate large outputs, use codemode (await tools.batch_search / tools.bash).",
		],
		parameters: Type.Object({
			cwd: Type.Optional(Type.String({ description: "Working directory (defaults to session cwd)" })),
			maxChars: Type.Optional(Type.Number({ description: "Max output chars (default 8500, max 16000)" })),
			queries: Type.Array(
				Type.Object({
					type: Type.Union([
						Type.Literal("text"),
						Type.Literal("regex"),
						Type.Literal("symbol"),
						Type.Literal("glob"),
						Type.Literal("git"),
					]),
					pattern: Type.String({ description: "Search text, regex, symbol name, glob, or read-only git subcommand" }),
					path: Type.Optional(Type.String({ description: "Relative or absolute target path" })),
					glob: Type.Optional(Type.String({ description: "Filter glob for rg (e.g. '*.java')" })),
					caseSensitive: Type.Optional(Type.Boolean()),
					contextLines: Type.Optional(Type.Number()),
					maxResults: Type.Optional(Type.Number()),
				}),
				{ minItems: 1, maxItems: 20 },
			),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			stats.batchSearchCalls++;
			const cwd = resolveSafePath(ctx.cwd, params.cwd);
			const res = await runBatchSearch(cwd, params.queries, params.maxChars);
			return { content: [{ type: "text", text: res.text }], details: { queries: params.queries.length, truncated: res.truncated } };
		},
	});

	pi.registerTool({
		name: "quick_outline",
		label: "Quick Outline",
		executionMode: "parallel",
		description:
			"Extract structural symbol outlines or signatures-only skeletons for up to 40 files in one call without reading full file bodies.",
		promptSnippet: "Inspect structure/symbols of multiple files in one quick_outline call before reading targeted line slices.",
		parameters: Type.Object({
			cwd: Type.Optional(Type.String()),
			paths: Type.Array(Type.String(), { minItems: 1, maxItems: 40 }),
			mode: Type.Optional(Type.Union([Type.Literal("outline"), Type.Literal("skeleton")])),
			maxChars: Type.Optional(Type.Number()),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			stats.outlineCalls++;
			const cwd = resolveSafePath(ctx.cwd, params.cwd);
			const res = await runQuickOutline({ cwd, paths: params.paths, mode: params.mode, maxChars: params.maxChars });
			return { content: [{ type: "text", text: res.text }], details: { files: params.paths.length, truncated: res.truncated } };
		},
	});

	pi.registerTool({
		name: "read_slices",
		label: "Read Slices",
		executionMode: "parallel",
		description:
			"Read targeted [startLine, endLine] ranges across up to 30 files in one call. Much faster than multiple read or sed -n calls.",
		promptSnippet: "Read multiple scattered line ranges across files in one read_slices call.",
		parameters: Type.Object({
			cwd: Type.Optional(Type.String()),
			maxChars: Type.Optional(Type.Number()),
			slices: Type.Array(
				Type.Object({
					path: Type.String(),
					ranges: Type.Array(Type.Array(Type.Number(), { minItems: 2, maxItems: 2 }), { minItems: 1 }),
				}),
				{ minItems: 1, maxItems: 30 },
			),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			stats.sliceCalls++;
			const cwd = resolveSafePath(ctx.cwd, params.cwd);
			const res = await runReadSlices(cwd, params.slices, params.maxChars);
			return { content: [{ type: "text", text: res.text }], details: { files: params.slices.length, truncated: res.truncated } };
		},
	});

	pi.registerTool({
		name: "multi_edit",
		label: "Multi Edit",
		executionMode: "sequential",
		description:
			"Apply multiple exact-text hunks across one or more files in a single call, validating all hunks before writing.",
		promptSnippet: "Batch multiple edits across one or more files into one multi_edit call.",
		parameters: Type.Object({
			cwd: Type.Optional(Type.String()),
			bestEffort: Type.Optional(Type.Boolean()),
			edits: Type.Array(
				Type.Object({
					path: Type.String(),
					hunks: Type.Array(
						Type.Object({
							oldText: Type.String(),
							newText: Type.String(),
							replaceAll: Type.Optional(Type.Boolean()),
						}),
						{ minItems: 1 },
					),
				}),
				{ minItems: 1, maxItems: 30 },
			),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			stats.multiEditCalls++;
			const cwd = resolveSafePath(ctx.cwd, params.cwd);
			const res = await runMultiEdit(cwd, params.edits, params.bestEffort === true);
			for (const e of params.edits) invalidatePath(cwd, e.path);
			const failed = res.applied === 0 && res.errors.length > 0;
			return {
				isError: failed,
				content: [{ type: "text", text: res.summary }],
				details: { applied: res.applied, totalHunks: res.totalHunks, errors: res.errors.length },
			};
		},
	});

	pi.on("tool_call", (event, ctx) => {
		if (event.toolName === "bash") {
			const cmd = String((event.input as { command?: unknown })?.command ?? "");
			if (isUnboundedScanCommand(cmd)) {
				return {
					block: true,
					reason: "[pi-fast] Avoid recursive grep -r / ls -R / unbounded find. Use batch_search (rg/fd) instead.",
				};
			}
			return undefined;
		}

		if (event.toolName === "read") {
			if (event.parentToolCallId) return undefined;
			const input = event.input as { path?: unknown; offset?: unknown; limit?: unknown };
			if (typeof input?.path !== "string") return undefined;
			const resolved = resolveSafePath(ctx.cwd, input.path);
			try {
				const st = fs.statSync(resolved);
				const real = fs.realpathSync(resolved);
				const offset = typeof input.offset === "number" ? input.offset : 1;
				const limit = typeof input.limit === "number" ? input.limit : "ALL";
				pendingReadMeta.set(event.toolCallId, {
					pathKey: `${real}:${offset}:${limit}`,
					realPath: real,
					mtimeMs: st.mtimeMs,
					size: st.size,
				});
			} catch {
				// Ignore missing files; let native read report error.
			}
			return undefined;
		}

		if (event.toolName === "edit" || event.toolName === "write") {
			const input = event.input as { path?: unknown };
			if (typeof input?.path === "string") {
				invalidatePath(ctx.cwd, input.path);
			}
		}
		return undefined;
	});

	pi.on("tool_result", (event, ctx) => {
		if (event.parentToolCallId) return undefined;
		if (event.toolName === "read") {
			const meta = pendingReadMeta.get(event.toolCallId);
			pendingReadMeta.delete(event.toolCallId);
			if (!meta || event.isError) return undefined;
			const hasImage = event.content.some((p) => p.type === "image");
			if (hasImage) return undefined;

			const prev = readCache.get(meta.pathKey);
			const textLen = event.content.reduce((sum, p) => sum + (p.type === "text" ? p.text.length : 0), 0);
			if (prev && prev.mtimeMs === meta.mtimeMs && prev.size === meta.size && textLen > 1500 && turnCounter - prev.turn < 40) {
				stats.dedupedReads++;
				stats.charsSavedByDedup += textLen;
				return {
					content: [
						{
							type: "text" as const,
							text: `[pi-fast] Unchanged since turn ${prev.turn} (${textLen} chars omitted; already in active context). Use a different offset/limit or read_slices if you need a fresh slice.`,
						},
					],
				};
			}
			readCache.set(meta.pathKey, {
				mtimeMs: meta.mtimeMs,
				size: meta.size,
				chars: textLen,
				turn: turnCounter,
			});
			return undefined;
		}

		if ((event.toolName === "bash" || event.toolName === "grep" || event.toolName === "find") && event.content.length > 0) {
			const textParts = event.content.filter((p) => p.type === "text");
			const otherParts = event.content.filter((p) => p.type !== "text");
			const joined = textParts.map((p) => p.text).join("\n");
			if (joined.length > BLOAT_THRESHOLD_CHARS) {
				const compacted = compactText(joined, BLOAT_THRESHOLD_CHARS, `pi-fast-${event.toolName}`);
				stats.compactedOutputs++;
				stats.charsSavedByCompaction += joined.length - compacted.text.length;
				return {
					content: [{ type: "text" as const, text: compacted.text }, ...otherParts],
				};
			}
		}
		return undefined;
	});

	pi.on("turn_end", (_event, ctx) => {
		if (!ctx.hasUI) return;
		const entries = ctx.sessionManager.getBranch();
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i];
			if (entry.type === "message" && entry.message.role === "assistant" && entry.message.usage) {
				const u = entry.message.usage;
				const promptTokens = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
				if (promptTokens > 260_000) {
					ctx.ui.setStatus("pi-fast", `ctx ${Math.round(promptTokens / 1000)}k (>260k: auto-compact pending)`);
				} else if (stats.dedupedReads > 0 || stats.compactedOutputs > 0) {
					const savedKb = Math.round((stats.charsSavedByDedup + stats.charsSavedByCompaction) / 1024);
					ctx.ui.setStatus("pi-fast", `saved ${savedKb}KB`);
				}
				break;
			}
		}
	});

	pi.registerCommand("fast-stats", {
		description: "Show pi-fast tool batching, read-dedup, and output compaction savings",
		handler: async (_args, ctx) => {
			const savedKb = ((stats.charsSavedByDedup + stats.charsSavedByCompaction) / 1024).toFixed(1);
			const lines = [
				`pi-fast batches: search=${stats.batchSearchCalls}, outline=${stats.outlineCalls}, slices=${stats.sliceCalls}, multi_edit=${stats.multiEditCalls}`,
				`Context saved: ${savedKb} KB (deduped_reads=${stats.dedupedReads}, compacted_outputs=${stats.compactedOutputs})`,
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
