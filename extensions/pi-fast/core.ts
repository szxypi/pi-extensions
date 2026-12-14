import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const DEFAULT_MAX_CHARS = 8500;
export const MAX_ALLOWED_CHARS = 16000;
export const MAX_BATCH_QUERIES = 20;
export const MAX_OUTLINE_FILES = 40;
export const MAX_SLICE_ENTRIES = 30;
export const BLOAT_THRESHOLD_CHARS = 14000;

const READONLY_GIT_SUBCOMMANDS = new Set([
	"status",
	"diff",
	"log",
	"show",
	"branch",
	"rev-parse",
	"ls-files",
	"blame",
	"describe",
	"tag",
	"shortlog",
]);

export const UNBOUNDED_SCAN_RE = /(?:^|[;&|]\s*)(?:grep\s+-[a-zA-Z]*r[a-zA-Z]*\b|ls\s+-[a-zA-Z]*R[a-zA-Z]*\b|find\s+(?:\.|\/|~)(?:\s|$))/;

export function isUnboundedScanCommand(command: string): boolean {
	const trimmed = command.trim();
	if (!UNBOUNDED_SCAN_RE.test(trimmed)) return false;
	if (/\bfind\s+\/(?:\s|$)/.test(trimmed)) return true;
	return !/-maxdepth\b/.test(trimmed);
}

const SKIP_GLOBS = [
	"!**/node_modules/**",
	"!**/.git/**",
	"!**/target/**",
	"!**/dist/**",
	"!**/build/**",
	"!**/bundle/**",
	"!**/.venv/**",
	"!**/package-lock.json",
	"!**/pnpm-lock.yaml",
	"!**/yarn.lock",
	"!**/*.min.js",
	"!**/*.min.css",
	"!**/*.min.mjs",
	"!**/*.map",
];

export interface SearchQuery {
	type: "text" | "regex" | "symbol" | "glob" | "git";
	pattern: string;
	path?: string;
	glob?: string;
	caseSensitive?: boolean;
	contextLines?: number;
	maxResults?: number;
}

export interface OutlineOptions {
	cwd: string;
	paths: string[];
	mode?: "outline" | "skeleton";
	maxChars?: number;
}

export interface SliceRequest {
	path: string;
	ranges: number[][];
}

export interface EditHunk {
	oldText: string;
	newText: string;
	replaceAll?: boolean;
}

export interface FileEditSpec {
	path: string;
	hunks: EditHunk[];
}

export function resolveSafePath(cwd: string, targetPath?: string): string {
	if (!targetPath || targetPath === ".") return path.resolve(cwd);
	const expanded = targetPath.startsWith("~/") ? path.join(os.homedir(), targetPath.slice(2)) : targetPath;
	return path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(cwd, expanded);
}

export function clampMaxChars(value?: number): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return DEFAULT_MAX_CHARS;
	return Math.max(500, Math.min(MAX_ALLOWED_CHARS, Math.floor(value)));
}

export function spillText(prefix: string, content: string): string {
	const name = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.log`;
	const filePath = path.join(os.tmpdir(), name);
	fs.writeFileSync(filePath, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
	return filePath;
}

export function compactText(text: string, maxChars: number, spillPrefix = "pi-fast"): { text: string; truncated: boolean; spillPath?: string } {
	if (text.length <= maxChars) return { text, truncated: false };
	const spillPath = spillText(spillPrefix, text);
	const headBudget = Math.floor(maxChars * 0.4);
	const tailBudget = Math.max(200, maxChars - headBudget - 180);
	const head = text.slice(0, headBudget);
	const tail = text.slice(text.length - tailBudget);
	const omittedLines = text.slice(headBudget, text.length - tailBudget).split("\n").length;
	return {
		text: `${head}\n\n... [pi-fast: ${text.length - headBudget - tailBudget} chars / ~${omittedLines} lines omitted; full output saved to ${spillPath}] ...\n\n${tail}`,
		truncated: true,
		spillPath,
	};
}

function escapeRegex(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildSymbolRegex(symbol: string): string {
	const escaped = escapeRegex(symbol.trim());
	return `(?:^|\\s)(?:export\\s+(?:default\\s+)?)?(?:async\\s+)?(?:public\\s+|private\\s+|protected\\s+|static\\s+|final\\s+|abstract\\s+|readonly\\s+)*(?:class|interface|enum|record|struct|trait|impl|type|function|def|fn|func|const|let|var)\\s+${escaped}\\b|\\b${escaped}\\s*[:=]\\s*(?:async\\s+)?(?:function|\\([^)]*\\)\\s*=>)`;
}

function tokenizeGitArgs(pattern: string): string[] {
	const args: string[] = [];
	const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(pattern)) !== null) {
		args.push(m[1] ?? m[2] ?? m[3]);
	}
	return args;
}

async function runCmd(bin: string, args: string[], cwd: string, timeoutMs = 15000): Promise<{ code: number; stdout: string; stderr: string }> {
	try {
		const { stdout, stderr } = await execFileAsync(bin, args, {
			cwd,
			timeout: timeoutMs,
			maxBuffer: 4 * 1024 * 1024,
			encoding: "utf8",
		});
		return { code: 0, stdout: stdout ?? "", stderr: stderr ?? "" };
	} catch (err: any) {
		return {
			code: typeof err?.code === "number" ? err.code : 1,
			stdout: String(err?.stdout ?? ""),
			stderr: String(err?.stderr ?? err?.message ?? ""),
		};
	}
}

async function runSingleQuery(cwd: string, q: SearchQuery, index: number): Promise<string> {
	const target = resolveSafePath(cwd, q.path);
	const maxResults = Math.max(1, Math.min(200, q.maxResults ?? 40));
	const header = `### [${index + 1}] ${q.type}: ${q.pattern}${q.path ? ` (${q.path})` : ""}`;

	if (q.type === "glob") {
		const args = ["--hidden", "--follow", "--exclude", ".git", "--exclude", "node_modules", "--max-results", String(maxResults)];
		if (q.pattern && q.pattern !== "*") {
			if (q.pattern.includes("/")) args.push("--full-path");
			args.push("--glob", q.pattern, target);
		} else {
			args.push(".", target);
		}
		const res = await runCmd("fd", args, cwd);
		if (res.code !== 0 && !res.stdout) {
			return `${header}\n[error] ${res.stderr.trim() || `fd exited ${res.code}`}`;
		}
		const lines = res.stdout.trim().split("\n").filter(Boolean).map((p) => path.relative(cwd, path.resolve(cwd, p)) || p);
		return `${header} (${lines.length} matches)\n${lines.join("\n") || "(no matches)"}`;
	}

	if (q.type === "git") {
		const gitArgs = tokenizeGitArgs(q.pattern);
		const sub = gitArgs[0] ?? "";
		if (!READONLY_GIT_SUBCOMMANDS.has(sub)) {
			return `${header}\n[blocked] Only read-only git subcommands (${[...READONLY_GIT_SUBCOMMANDS].join(", ")}) are allowed in batch_search.`;
		}
		const fullArgs = q.path ? ["-C", target, ...gitArgs] : gitArgs;
		const res = await runCmd("git", fullArgs, cwd);
		const out = (res.stdout || res.stderr).trim();
		const lines = out.split("\n");
		const clipped = lines.length > maxResults ? `${lines.slice(0, maxResults).join("\n")}\n... (${lines.length - maxResults} more lines)` : out;
		return `${header}\n${clipped || "(empty)"}`;
	}

	// text, regex, or symbol -> ripgrep
	const pattern = q.type === "symbol" ? buildSymbolRegex(q.pattern) : q.pattern;
	const args = ["--no-heading", "--line-number", "--color=never", "--max-columns=300", "--max-count", String(maxResults)];
	if (q.type === "text") args.push("--fixed-strings");
	if (q.caseSensitive === false) args.push("-i");
	if (typeof q.contextLines === "number" && q.contextLines > 0) {
		args.push("-C", String(Math.min(10, Math.floor(q.contextLines))));
	}
	if (q.glob) {
		args.push("--glob", q.glob);
	} else {
		for (const sg of SKIP_GLOBS) args.push("--glob", sg);
	}
	args.push("--", pattern, target);

	const res = await runCmd("rg", args, cwd);
	if (res.code === 1 && !res.stdout.trim()) {
		return `${header}\n(no matches)`;
	}
	if (res.code > 1) {
		return `${header}\n[error] ${res.stderr.trim() || `rg exited ${res.code}`}`;
	}
	const lines = res.stdout.trim().split("\n").filter(Boolean);
	const limited = lines.slice(0, maxResults * 2);
	const suffix = lines.length > limited.length ? `\n... (${lines.length - limited.length} more lines)` : "";
	return `${header} (${lines.length} lines)\n${limited.join("\n")}${suffix}`;
}

export async function runBatchSearch(cwd: string, queries: SearchQuery[], maxChars?: number): Promise<{ text: string; truncated: boolean }> {
	const cap = clampMaxChars(maxChars);
	const batch = queries.slice(0, MAX_BATCH_QUERIES);
	const parts = await Promise.all(batch.map((q, idx) => runSingleQuery(cwd, q, idx)));
	const combined = parts.join("\n\n");
	const compacted = compactText(combined, cap, "pi-fast-search");
	return { text: compacted.text, truncated: compacted.truncated };
}

interface OutlineItem {
	line: number;
	text: string;
}

export function extractOutlineLines(filePath: string, content: string, mode: "outline" | "skeleton" = "outline"): OutlineItem[] {
	const ext = path.extname(filePath).toLowerCase();
	const lines = content.split(/\r?\n/);
	const items: OutlineItem[] = [];
	const push = (lineNo: number, raw: string) => {
		const trimmed = raw.trim().replace(/\s+/g, " ");
		if (!trimmed) return;
		const clean = mode === "skeleton" ? trimmed.replace(/\{.*$/, "").trim() : trimmed;
		items.push({ line: lineNo, text: clean.slice(0, 140) });
	};

	if (ext === ".md" || ext === ".mdx") {
		for (let i = 0; i < lines.length; i++) {
			if (/^#{1,4}\s+\S/.test(lines[i])) push(i + 1, lines[i]);
		}
		return items;
	}

	if (ext === ".json") {
		for (let i = 0; i < lines.length; i++) {
			if (/^\s{0,4}"[^"]+"\s*:/.test(lines[i])) push(i + 1, lines[i]);
		}
		return items.slice(0, 80);
	}

	if (ext === ".yaml" || ext === ".yml") {
		for (let i = 0; i < lines.length; i++) {
			if (/^[a-zA-Z0-9_.-]+\s*:|^\s{2}[a-zA-Z0-9_.-]+\s*:/.test(lines[i])) push(i + 1, lines[i]);
		}
		return items.slice(0, 80);
	}

	if (ext === ".py") {
		for (let i = 0; i < lines.length; i++) {
			if (/^(?:async\s+def|def|class)\s+\w+/.test(lines[i]) || /^\s{2,4}(?:async\s+def|def)\s+\w+/.test(lines[i])) {
				push(i + 1, lines[i]);
			}
		}
		return items;
	}

	if (ext === ".java" || ext === ".kt" || ext === ".cs") {
		for (let i = 0; i < lines.length; i++) {
			const l = lines[i];
			if (
				/^\s*(?:public|private|protected|internal|abstract|final|static|\s)*(?:class|interface|enum|record)\s+\w+/.test(l) ||
				/^\s*(?:public|private|protected)\s+(?:static\s+|final\s+|synchronized\s+|default\s+|abstract\s+)*(?:<[^>]+>\s+)?[\w<>[\], ?]+\s+\w+\s*\(/.test(l)
			) {
				push(i + 1, l);
			}
		}
		return items;
	}

	if (ext === ".go" || ext === ".rs") {
		for (let i = 0; i < lines.length; i++) {
			const l = lines[i];
			if (/^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|func|struct|enum|trait|impl|type|interface|mod)\b/.test(l.trim())) {
				push(i + 1, l);
			}
		}
		return items;
	}

	// TS / JS / Vue / Svelte / HTML / fallback
	const isMarkup = ext === ".vue" || ext === ".svelte" || ext === ".html";
	for (let i = 0; i < lines.length; i++) {
		const l = lines[i];
		const t = l.trim();
		if (!t || t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) continue;
		if (isMarkup && /^<(?:template|script|style)\b/.test(t)) {
			push(i + 1, l);
			continue;
		}
		if (
			/^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+\w+/.test(t) ||
			/^(?:export\s+)?(?:abstract\s+)?class\s+\w+/.test(t) ||
			/^(?:export\s+)?(?:interface|type|enum)\s+\w+/.test(t) ||
			/^(?:export\s+)?(?:const|let)\s+\w+\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[a-zA-Z_]\w*)\s*=>/.test(t) ||
			(isMarkup && /^(?:data|computed|methods|watch|props|emits|mounted|created|setup)\s*(?:\(|:)/.test(t)) ||
			/^\s{2,4}(?:public\s+|private\s+|protected\s+|async\s+|static\s+|get\s+|set\s+)*(?!if|for|while|switch|catch|return|throw)[a-zA-Z_$][\w$]*\s*\([^;]*\)\s*(?::\s*[^{]+)?\{/.test(l)
		) {
			push(i + 1, l);
		}
	}
	return items;
}

export async function runQuickOutline(opts: OutlineOptions): Promise<{ text: string; truncated: boolean }> {
	const mode = opts.mode ?? "outline";
	const cap = clampMaxChars(opts.maxChars);
	const files = opts.paths.slice(0, MAX_OUTLINE_FILES);

	const results = await Promise.all(
		files.map(async (rawPath) => {
			const full = resolveSafePath(opts.cwd, rawPath);
			try {
				const content = await fsp.readFile(full, "utf8");
				const lineCount = content.split(/\r?\n/).length;
				const items = extractOutlineLines(full, content, mode);
				const rel = path.relative(opts.cwd, full) || rawPath;
				if (items.length === 0) {
					return `## ${rel} (${lineCount} lines)\n  (no top-level symbols detected)`;
				}
				return `## ${rel} (${lineCount} lines, ${items.length} symbols)\n${items.map((it) => `  L${it.line}: ${it.text}`).join("\n")}`;
			} catch (err: any) {
				return `## ${rawPath}\n  [error] ${err?.message ?? String(err)}`;
			}
		}),
	);

	return compactText(results.join("\n\n"), cap, "pi-fast-outline");
}

export async function runReadSlices(cwd: string, slices: SliceRequest[], maxChars?: number): Promise<{ text: string; truncated: boolean }> {
	const cap = clampMaxChars(maxChars);
	const batch = slices.slice(0, MAX_SLICE_ENTRIES);

	const parts = await Promise.all(
		batch.map(async (item) => {
			const full = resolveSafePath(cwd, item.path);
			try {
				const content = await fsp.readFile(full, "utf8");
				const lines = content.split(/\r?\n/);
				const rel = path.relative(cwd, full) || item.path;
				const blocks: string[] = [];
				for (const range of item.ranges ?? []) {
					const start = Math.max(1, Math.floor(range[0] ?? 1));
					const end = Math.min(lines.length, Math.max(start, Math.floor(range[1] ?? start + 120)));
					const slice = lines.slice(start - 1, end).map((line, idx) => `${start + idx}: ${line}`);
					blocks.push(`### ${rel}:L${start}-${end} (of ${lines.length})\n${slice.join("\n")}`);
				}
				return blocks.join("\n\n");
			} catch (err: any) {
				return `### ${item.path}\n[error] ${err?.message ?? String(err)}`;
			}
		}),
	);

	return compactText(parts.filter(Boolean).join("\n\n"), cap, "pi-fast-slices");
}

function findNearestLineHint(content: string, oldText: string): string {
	const firstLine = oldText.split(/\r?\n/).find((l) => l.trim().length >= 6)?.trim();
	if (!firstLine) return "";
	const lines = content.split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		if (lines[i].includes(firstLine)) {
			return ` (nearest match for "${firstLine.slice(0, 50)}" at line ${i + 1})`;
		}
	}
	return "";
}

export async function runMultiEdit(
	cwd: string,
	edits: FileEditSpec[],
	bestEffort = false,
): Promise<{ applied: number; totalHunks: number; errors: string[]; summary: string }> {
	const plannedByPath = new Map<string, { full: string; rel: string; nextContent: string; hunks: number }>();
	const errors: string[] = [];

	for (const spec of edits) {
		const full = resolveSafePath(cwd, spec.path);
		const rel = path.relative(cwd, full) || spec.path;
		const existing = plannedByPath.get(full);
		let content: string;
		if (existing) {
			content = existing.nextContent;
		} else {
			try {
				content = await fsp.readFile(full, "utf8");
			} catch (err: any) {
				errors.push(`${rel}: cannot read (${err?.message ?? String(err)})`);
				if (!bestEffort) return { applied: 0, totalHunks: 0, errors, summary: errors.join("\n") };
				continue;
			}
		}

		let next = content;
		let appliedHunks = 0;
		let fileFailed = false;
		for (let i = 0; i < (spec.hunks ?? []).length; i++) {
			const h = spec.hunks[i];
			if (!h.oldText) {
				errors.push(`${rel} hunk[${i}]: oldText must be non-empty`);
				fileFailed = true;
				break;
			}
			if (h.oldText === h.newText) {
				errors.push(`${rel} hunk[${i}]: oldText === newText`);
				fileFailed = true;
				break;
			}
			const firstIdx = next.indexOf(h.oldText);
			if (firstIdx === -1) {
				errors.push(`${rel} hunk[${i}]: oldText not found${findNearestLineHint(next, h.oldText)}`);
				fileFailed = true;
				break;
			}
			if (h.replaceAll) {
				next = next.split(h.oldText).join(h.newText);
			} else {
				const secondIdx = next.indexOf(h.oldText, firstIdx + h.oldText.length);
				if (secondIdx !== -1) {
					errors.push(`${rel} hunk[${i}]: oldText matches multiple locations; include more context or set replaceAll=true`);
					fileFailed = true;
					break;
				}
				next = next.slice(0, firstIdx) + h.newText + next.slice(firstIdx + h.oldText.length);
			}
			appliedHunks++;
		}

		if (fileFailed) {
			if (!bestEffort) return { applied: 0, totalHunks: 0, errors, summary: errors.join("\n") };
			continue;
		}
		plannedByPath.set(full, {
			full,
			rel,
			nextContent: next,
			hunks: (existing?.hunks ?? 0) + appliedHunks,
		});
	}

	const planned = [...plannedByPath.values()];
	let totalHunks = 0;
	for (const p of planned) {
		await fsp.writeFile(p.full, p.nextContent, "utf8");
		totalHunks += p.hunks;
	}
	const lines = planned.map((p) => `OK ${p.rel} (${p.hunks} hunk${p.hunks === 1 ? "" : "s"})`);
	if (errors.length > 0) lines.push(...errors.map((e) => `ERR ${e}`));
	return { applied: planned.length, totalHunks, errors, summary: lines.join("\n") };
}
