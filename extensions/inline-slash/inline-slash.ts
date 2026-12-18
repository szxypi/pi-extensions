/**
 * Pure inline slash-command detection, completion, and submit-time expansion helpers.
 * No pi runtime imports so logic can be unit-tested cleanly with node:test.
 */

export interface InlineSlashToken {
	/** Full token before cursor including leading "/", e.g. "/sim" or "/". */
	prefix: string;
	/** Substring after "/", e.g. "sim" or "". */
	query: string;
	/** UTF-16 index of "/" in textBeforeCursor. */
	startCol: number;
	/** True when nothing appears after "/". */
	isBare: boolean;
}

export interface InlineSlashApplyResult {
	line: string;
	cursorCol: number;
}

export interface ExpandableSlashCommand {
	name: string;
	source: "extension" | "prompt" | "skill";
	path?: string;
	baseDir?: string;
}

export interface ExpandInlineOptions {
	readFile: (path: string) => string;
	stripFrontmatter?: (content: string) => string;
}

/**
 * Matches pi's built-in start-of-message slash command rule:
 * only cursorLine 0 where leading whitespace + "/" starts the prompt.
 */
export function isStartOfMessageSlash(
	lines: readonly string[],
	cursorLine: number,
	textBeforeCursor: string,
): boolean {
	if (cursorLine !== 0) {
		return false;
	}
	const trimmed = textBeforeCursor.trimStart();
	return trimmed.startsWith("/");
}

/**
 * Extract an inline slash-command token immediately before the cursor.
 *
 * Returns null for:
 * - start-of-message slash commands on line 0 (handled natively by pi)
 * - tokens not preceded by whitespace or line start (e.g. "你好/s", "(/s", "src/foo")
 * - path-like tokens containing another "/" (e.g. "/tmp/foo", "//")
 * - empty "/" after cursor text unless requireQuery is false
 */
export function extractInlineSlashToken(
	lines: readonly string[],
	cursorLine: number,
	textBeforeCursor: string,
	options?: { requireQuery?: boolean },
): InlineSlashToken | null {
	if (isStartOfMessageSlash(lines, cursorLine, textBeforeCursor)) {
		return null;
	}

	let tokenStart = textBeforeCursor.length;
	while (tokenStart > 0 && !/\s/.test(textBeforeCursor[tokenStart - 1] ?? "")) {
		tokenStart--;
	}

	const token = textBeforeCursor.slice(tokenStart);
	if (!token.startsWith("/")) {
		return null;
	}

	const query = token.slice(1);
	if (query.includes("/")) {
		return null;
	}

	const isBare = query.length === 0;
	if (isBare && options?.requireQuery !== false) {
		return null;
	}

	return {
		prefix: token,
		query,
		startCol: tokenStart,
		isBare,
	};
}

/**
 * Returns true if the cursor sits inside an inline slash command name token
 * (either bare "/" or "/query"), or natively at the start of the message.
 */
export function shouldSuppressFileCompletion(
	lines: readonly string[],
	cursorLine: number,
	cursorCol: number,
): boolean {
	const textBeforeCursor = (lines[cursorLine] ?? "").slice(0, cursorCol);
	return extractInlineSlashToken(lines, cursorLine, textBeforeCursor, { requireQuery: false }) !== null;
}

export interface AutocompleteItemLike {
	value: string;
	label: string;
	description?: string;
}

export interface AutocompleteSuggestionsLike {
	items: AutocompleteItemLike[];
	prefix: string;
}

export interface AutocompleteProviderLike {
	triggerCharacters?: string[];
	getSuggestions(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		options: { signal: AbortSignal; force?: boolean },
	): Promise<AutocompleteSuggestionsLike | null>;
	applyCompletion(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		item: AutocompleteItemLike,
		prefix: string,
	): {
		lines: string[];
		cursorLine: number;
		cursorCol: number;
	};
	shouldTriggerFileCompletion?(lines: string[], cursorLine: number, cursorCol: number): boolean;
}

const INLINE_SLASH_WRAPPED = Symbol.for("pi-extensions.inline-slash.wrapped-provider");

export interface WrapAutocompleteOptions {
	isExplicitTab?: (signal: AbortSignal) => boolean;
}

/**
 * Wrap an AutocompleteProvider so inline slash tokens after text or on later
 * lines suggest commands cleanly without leaking root "/" filesystem entries.
 */
export function wrapInlineAutocompleteProvider<T extends AutocompleteProviderLike>(
	base: T,
	options?: WrapAutocompleteOptions,
): T {
	if ((base as unknown as Record<symbol, unknown>)[INLINE_SLASH_WRAPPED]) {
		return base;
	}

	const isExplicitTab = options?.isExplicitTab ?? (() => false);
	const inlineItems = new WeakSet<AutocompleteItemLike>();

	const wrapped: AutocompleteProviderLike & Record<symbol, unknown> = {
		[INLINE_SLASH_WRAPPED]: true,
		get triggerCharacters() {
			return base.triggerCharacters;
		},
		set triggerCharacters(value: string[] | undefined) {
			base.triggerCharacters = value;
		},
		async getSuggestions(lines, cursorLine, cursorCol, reqOptions) {
			const allowBareInline = isExplicitTab(reqOptions.signal);
			const currentLine = lines[cursorLine] ?? "";
			const textBeforeCursor = currentLine.slice(0, cursorCol);
			const inline = extractInlineSlashToken(lines, cursorLine, textBeforeCursor, { requireQuery: false });

			if (!inline || reqOptions.force) {
				return base.getSuggestions(lines, cursorLine, cursorCol, reqOptions);
			}

			if (inline.isBare && !allowBareInline) {
				return null;
			}

			const result = await base.getSuggestions([inline.prefix], 0, inline.prefix.length, {
				signal: reqOptions.signal,
				force: false,
			});
			if (!result || !Array.isArray(result.items) || result.items.length === 0) {
				return null;
			}

			for (const item of result.items) {
				inlineItems.add(item);
			}

			return {
				items: result.items,
				prefix: inline.prefix,
			};
		},
		applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
			const currentLine = lines[cursorLine] ?? "";
			const textBeforeCursor = currentLine.slice(0, cursorCol);
			const isInlineTokenMatch =
				!isStartOfMessageSlash(lines, cursorLine, textBeforeCursor) &&
				prefix.startsWith("/") &&
				!prefix.slice(1).includes("/") &&
				!item.value.startsWith("/") &&
				extractInlineSlashToken(lines, cursorLine, textBeforeCursor, { requireQuery: false })?.prefix === prefix;

			if (inlineItems.has(item) || isInlineTokenMatch) {
				const applied = applyInlineSlashCompletion(currentLine, cursorCol, prefix, item.value);
				const nextLines = [...lines];
				nextLines[cursorLine] = applied.line;
				return {
					lines: nextLines,
					cursorLine,
					cursorCol: applied.cursorCol,
				};
			}

			return base.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
		},
		shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
			if (shouldSuppressFileCompletion(lines, cursorLine, cursorCol)) {
				return false;
			}
			return base.shouldTriggerFileCompletion ? base.shouldTriggerFileCompletion(lines, cursorLine, cursorCol) : true;
		},
	};

	return wrapped as unknown as T;
}

/**
 * Additional non-alphanumeric characters that can appear in slash command names
 * (such as ":" in "skill:name") and should auto-trigger autocomplete when typed.
 */
export function isInlineSlashTriggerChar(char: string): boolean {
	return char === ":";
}

/**
 * Apply an inline slash command completion at cursorCol, preserving text before
 * and after the completed token and leaving a trailing space after the command.
 */
export function applyInlineSlashCompletion(
	line: string,
	cursorCol: number,
	prefix: string,
	value: string,
): InlineSlashApplyResult {
	const start = Math.max(0, cursorCol - prefix.length);
	const beforePrefix = line.slice(0, start);
	const afterCursor = line.slice(cursorCol);
	const trailingSpace = afterCursor.startsWith(" ") || afterCursor.startsWith("\t") ? "" : " ";
	const inserted = `/${value}${trailingSpace}`;
	return {
		line: `${beforePrefix}${inserted}${afterCursor}`,
		cursorCol: beforePrefix.length + value.length + 2,
	};
}

function defaultStripFrontmatter(content: string): string {
	const normalized = content.replace(/\r\n/g, "\n");
	if (!normalized.startsWith("---\n")) {
		return content;
	}
	const endIndex = normalized.indexOf("\n---\n", 4);
	if (endIndex !== -1) {
		return normalized.slice(endIndex + 5);
	}
	if (normalized.endsWith("\n---")) {
		return "";
	}
	return content;
}

function substituteEmptyTemplateArgs(content: string): string {
	return content.replace(
		/\$\{(\d+|ARGUMENTS|@):-([^}]*)\}|\$\{@:(\d+)(?::(\d+))?\}|\$(ARGUMENTS|@|\d+)/g,
		(_match, defaultTarget, defaultValue) => {
			if (defaultTarget) {
				return defaultValue ?? "";
			}
			return "";
		},
	);
}

/**
 * Return character offsets in text that are outside Markdown fenced code blocks
 * and inline code spans, as half-open [start, end) segments.
 */
function findPlainTextSegments(text: string): Array<[number, number]> {
	const segments: Array<[number, number]> = [];
	const fenceLineRegex = /^[ ]{0,3}(`{3,}|~{3,})/;
	let pos = 0;
	let activeFenceChar: string | null = null;
	let activeFenceLen = 0;
	let plainStart = 0;

	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] ?? "";
		const lineStart = pos;
		const lineEnd = pos + line.length;
		const withNewlineEnd = i < lines.length - 1 ? lineEnd + 1 : lineEnd;

		const fenceMatch = fenceLineRegex.exec(line);
		if (activeFenceChar === null) {
			if (fenceMatch) {
				if (lineStart > plainStart) {
					segments.push([plainStart, lineStart]);
				}
				const fence = fenceMatch[1] ?? "```";
				activeFenceChar = fence[0] ?? "`";
				activeFenceLen = fence.length;
				plainStart = withNewlineEnd;
			}
		} else {
			const trimmed = line.trim();
			if (
				trimmed.length >= activeFenceLen &&
				[...trimmed].every((ch) => ch === activeFenceChar)
			) {
				activeFenceChar = null;
				activeFenceLen = 0;
				plainStart = withNewlineEnd;
			}
		}

		pos = withNewlineEnd;
	}

	if (activeFenceChar === null && plainStart < text.length) {
		segments.push([plainStart, text.length]);
	}

	// Further split out inline backtick code spans (`...`, ``...``).
	const finalSegments: Array<[number, number]> = [];
	for (const [segStart, segEnd] of segments) {
		let cursor = segStart;
		while (cursor < segEnd) {
			const tickIdx = text.indexOf("`", cursor);
			if (tickIdx === -1 || tickIdx >= segEnd) {
				finalSegments.push([cursor, segEnd]);
				break;
			}
			let tickLen = 1;
			while (tickIdx + tickLen < segEnd && text[tickIdx + tickLen] === "`") {
				tickLen++;
			}
			const opener = "`".repeat(tickLen);
			let searchFrom = tickIdx + tickLen;
			let closeIdx = -1;
			let closeEnd = -1;
			while (searchFrom < segEnd) {
				const candidate = text.indexOf(opener, searchFrom);
				if (candidate === -1 || candidate >= segEnd) {
					break;
				}
				let runEnd = candidate + tickLen;
				while (runEnd < segEnd && text[runEnd] === "`") {
					runEnd++;
				}
				if (runEnd - candidate === tickLen) {
					closeIdx = candidate;
					closeEnd = runEnd;
					break;
				}
				searchFrom = runEnd;
			}
			if (closeIdx === -1) {
				finalSegments.push([cursor, tickIdx + tickLen]);
				cursor = tickIdx + tickLen;
				continue;
			}
			if (tickIdx > cursor) {
				finalSegments.push([cursor, tickIdx]);
			}
			cursor = closeEnd;
		}
	}

	return finalSegments;
}

const TRAILING_PUNCTUATION = /[.,;:!?)}\]"'，。；：、！？]+$/;

function dirnameFallback(filePath: string): string {
	const normalized = filePath.replace(/\\/g, "/");
	const idx = normalized.lastIndexOf("/");
	return idx === -1 ? "." : normalized.slice(0, idx) || "/";
}

/**
 * Expand inline /skill:<name> and prompt template /<name> invocations that appear
 * after text or on later lines so the model receives the skill/template instructions.
 *
 * Prompts starting with "/" or "!" are returned unchanged for pi's native handling.
 */
export function expandInlineSlashInputs(
	text: string,
	commands: readonly ExpandableSlashCommand[],
	options: ExpandInlineOptions,
): string {
	if (!text || text.startsWith("/") || text.startsWith("!") || text.trimStart().startsWith("/")) {
		return text;
	}

	const expandableMap = new Map<string, ExpandableSlashCommand>();
	for (const cmd of commands) {
		if ((cmd.source === "skill" || cmd.source === "prompt") && cmd.path) {
			if (!expandableMap.has(cmd.name)) {
				expandableMap.set(cmd.name, cmd);
			}
		}
	}
	if (expandableMap.size === 0) {
		return text;
	}

	const strip = options.stripFrontmatter ?? defaultStripFrontmatter;
	const seenKeys = new Set<string>();
	const blocks: string[] = [];
	const segments = findPlainTextSegments(text);
	const slashTokenRegex = /\/([^\s/]+)/g;

	for (const [segStart, segEnd] of segments) {
		const slice = text.slice(segStart, segEnd);
		slashTokenRegex.lastIndex = 0;
		for (let match = slashTokenRegex.exec(slice); match !== null; match = slashTokenRegex.exec(slice)) {
			const globalIndex = segStart + match.index;
			if (globalIndex > 0 && !/\s/.test(text[globalIndex - 1] ?? "")) {
				continue;
			}
			const matchEnd = globalIndex + match[0].length;
			if (text[matchEnd] === "/") {
				continue;
			}

			const rawName = match[1] ?? "";
			let cmd = expandableMap.get(rawName);
			if (!cmd) {
				const strippedName = rawName.replace(TRAILING_PUNCTUATION, "");
				if (strippedName && strippedName !== rawName) {
					cmd = expandableMap.get(strippedName);
				}
			}
			if (!cmd || !cmd.path) {
				continue;
			}

			const dedupeKey = `${cmd.source}:${cmd.name}`;
			if (seenKeys.has(dedupeKey)) {
				continue;
			}
			seenKeys.add(dedupeKey);

			let rawContent: string;
			try {
				rawContent = options.readFile(cmd.path);
			} catch {
				continue;
			}

			const body = strip(rawContent).trim();
			if (!body) {
				continue;
			}

			if (cmd.source === "skill") {
				const skillName = cmd.name.startsWith("skill:") ? cmd.name.slice("skill:".length) : cmd.name;
				const baseDir = cmd.baseDir || dirnameFallback(cmd.path);
				blocks.push(
					`<skill name="${skillName}" location="${cmd.path}">\nReferences are relative to ${baseDir}.\n\n${body}\n</skill>`,
				);
			} else {
				const expandedBody = substituteEmptyTemplateArgs(body).trim();
				if (expandedBody) {
					blocks.push(
						`<prompt-template name="${cmd.name}" location="${cmd.path}">\n${expandedBody}\n</prompt-template>`,
					);
				}
			}
		}
	}

	if (blocks.length === 0) {
		return text;
	}
	return `${text}\n\n${blocks.join("\n\n")}`;
}
