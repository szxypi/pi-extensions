import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type AutocompleteProviderLike,
	type ExpandableSlashCommand,
	applyInlineSlashCompletion,
	expandInlineSlashInputs,
	extractInlineSlashToken,
	isInlineSlashTriggerChar,
	isStartOfMessageSlash,
	shouldSuppressFileCompletion,
	wrapInlineAutocompleteProvider,
} from "../extensions/inline-slash/inline-slash.ts";

test("isStartOfMessageSlash matches only cursorLine 0 leading /", () => {
	assert.equal(isStartOfMessageSlash(["/"], 0, "/"), true);
	assert.equal(isStartOfMessageSlash(["  /he"], 0, "  /he"), true);
	assert.equal(isStartOfMessageSlash(["hello /he"], 0, "hello /he"), false);
	assert.equal(isStartOfMessageSlash(["hello", "/he"], 1, "/he"), false);
	assert.equal(isStartOfMessageSlash(["", "/he"], 1, "/he"), false);
});

test("extractInlineSlashToken detects / commands preceded by whitespace", () => {
	assert.deepEqual(extractInlineSlashToken(["hello /s"], 0, "hello /s"), {
		prefix: "/s",
		query: "s",
		startCol: 6,
		isBare: false,
	});
	assert.deepEqual(extractInlineSlashToken(["你好 /co"], 0, "你好 /co"), {
		prefix: "/co",
		query: "co",
		startCol: 3,
		isBare: false,
	});
	assert.deepEqual(extractInlineSlashToken(["你好\u3000/co"], 0, "你好\u3000/co"), {
		prefix: "/co",
		query: "co",
		startCol: 3,
		isBare: false,
	});
	assert.deepEqual(extractInlineSlashToken(["use /skill:sim"], 0, "use /skill:sim"), {
		prefix: "/skill:sim",
		query: "skill:sim",
		startCol: 4,
		isBare: false,
	});
	assert.deepEqual(extractInlineSlashToken(["请用 /总结"], 0, "请用 /总结"), {
		prefix: "/总结",
		query: "总结",
		startCol: 3,
		isBare: false,
	});
});

test("extractInlineSlashToken handles bare / only when requireQuery is false", () => {
	assert.equal(extractInlineSlashToken(["hello /"], 0, "hello /"), null);
	assert.deepEqual(extractInlineSlashToken(["hello /"], 0, "hello /", { requireQuery: false }), {
		prefix: "/",
		query: "",
		startCol: 6,
		isBare: true,
	});
	assert.equal(extractInlineSlashToken(["line1", "/"], 1, "/"), null);
	assert.deepEqual(extractInlineSlashToken(["line1", "/"], 1, "/", { requireQuery: false }), {
		prefix: "/",
		query: "",
		startCol: 0,
		isBare: true,
	});
});

test("extractInlineSlashToken rejects start-of-message, attached /, paths, and completed words", () => {
	// Handled natively by pi at start of message
	assert.equal(extractInlineSlashToken(["/he"], 0, "/he"), null);
	assert.equal(extractInlineSlashToken(["  /he"], 0, "  /he"), null);
	// Missing preceding whitespace
	assert.equal(extractInlineSlashToken(["你好/s"], 0, "你好/s"), null);
	assert.equal(extractInlineSlashToken(["你好，/s"], 0, "你好，/s"), null);
	assert.equal(extractInlineSlashToken(["(/s"], 0, "(/s"), null);
	assert.equal(extractInlineSlashToken(['hello "/s'], 0, 'hello "/s'), null);
	assert.equal(extractInlineSlashToken(["src/foo/s"], 0, "src/foo/s"), null);
	assert.equal(extractInlineSlashToken(["https://a.com/x"], 0, "https://a.com/x"), null);
	// Path containing second /
	assert.equal(extractInlineSlashToken(["hello /tmp/foo"], 0, "hello /tmp/foo"), null);
	assert.equal(extractInlineSlashToken(["hello /etc/"], 0, "hello /etc/"), null);
	assert.equal(extractInlineSlashToken(["hello //note"], 0, "hello //note"), null);
	// Typing prose after completed inline command + space
	assert.equal(extractInlineSlashToken(["hello /help "], 0, "hello /help "), null);
	assert.equal(extractInlineSlashToken(["hello /help world"], 0, "hello /help world"), null);
	assert.equal(extractInlineSlashToken(["hello /model cla"], 0, "hello /model cla"), null);
});

test("extractInlineSlashToken handles multi-line prompts", () => {
	assert.deepEqual(extractInlineSlashToken(["line1", "/he"], 1, "/he"), {
		prefix: "/he",
		query: "he",
		startCol: 0,
		isBare: false,
	});
	assert.deepEqual(extractInlineSlashToken(["line1", "  please /si"], 1, "  please /si"), {
		prefix: "/si",
		query: "si",
		startCol: 9,
		isBare: false,
	});
});

test("applyInlineSlashCompletion replaces only token and preserves surrounding text", () => {
	assert.deepEqual(applyInlineSlashCompletion("hello /si", 9, "/si", "skill:simplify"), {
		line: "hello /skill:simplify ",
		cursorCol: 22,
	});
	assert.deepEqual(applyInlineSlashCompletion("你好 /co", 6, "/co", "compact"), {
		line: "你好 /compact ",
		cursorCol: 12,
	});
	// Avoid double space when space already follows cursor
	assert.deepEqual(applyInlineSlashCompletion("hello /si world", 9, "/si", "skill:simplify"), {
		line: "hello /skill:simplify world",
		cursorCol: 22,
	});
	// Preserve CJK text after cursor
	assert.deepEqual(applyInlineSlashCompletion("hello /si，看下", 9, "/si", "skill:simplify"), {
		line: "hello /skill:simplify ，看下",
		cursorCol: 22,
	});
	// Line > 0 with indentation
	assert.deepEqual(applyInlineSlashCompletion("   /co", 6, "/co", "compact"), {
		line: "   /compact ",
		cursorCol: 12,
	});
});

test("shouldSuppressFileCompletion suppresses only inline slash name tokens", () => {
	assert.equal(shouldSuppressFileCompletion(["hello /"], 0, 7), true);
	assert.equal(shouldSuppressFileCompletion(["hello /si"], 0, 9), true);
	assert.equal(shouldSuppressFileCompletion(["hello /tmp/"], 0, 11), false);
	assert.equal(shouldSuppressFileCompletion(["hello ./a"], 0, 9), false);
	assert.equal(shouldSuppressFileCompletion(["/he"], 0, 3), false);
});

test("isInlineSlashTriggerChar detects colon in skill prefix", () => {
	assert.equal(isInlineSlashTriggerChar(":"), true);
	assert.equal(isInlineSlashTriggerChar("/"), false);
	assert.equal(isInlineSlashTriggerChar(" "), false);
});

function createMockProvider(): AutocompleteProviderLike & {
	calls: Array<{ lines: string[]; cursorLine: number; cursorCol: number; force?: boolean }>;
} {
	const commands = [
		{ value: "help", label: "help", description: "Show help" },
		{ value: "compact", label: "compact", description: "Compact conversation" },
		{ value: "skill:simplify", label: "skill:simplify", description: "Simplify code" },
	];
	const calls: Array<{ lines: string[]; cursorLine: number; cursorCol: number; force?: boolean }> = [];
	return {
		calls,
		triggerCharacters: ["@"],
		async getSuggestions(lines, cursorLine, cursorCol, options) {
			calls.push({ lines: [...lines], cursorLine, cursorCol, force: options.force });
			const before = (lines[cursorLine] ?? "").slice(0, cursorCol);
			if (!options.force && before.trimStart().startsWith("/")) {
				const query = before.trimStart().slice(1);
				const items = commands
					.filter((c) => c.value.includes(query))
					.map((c) => ({ ...c }));
				return items.length ? { items, prefix: before.trimStart() } : null;
			}
			if (before.includes("/tmp/")) {
				return { items: [{ value: "/tmp/file.txt", label: "file.txt" }], prefix: "/tmp/" };
			}
			// Simulate root "/" file fallback leak in CombinedAutocompleteProvider
			if (before.endsWith("/")) {
				return { items: [{ value: "/bin/", label: "bin/" }], prefix: "/" };
			}
			return null;
		},
		applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
			const line = lines[cursorLine] ?? "";
			const before = line.slice(0, cursorCol - prefix.length);
			const after = line.slice(cursorCol);
			if (prefix.startsWith("/") && before.trim() === "" && !prefix.slice(1).includes("/")) {
				const next = [...lines];
				next[cursorLine] = `${before}/${item.value} ${after}`;
				return { lines: next, cursorLine, cursorCol: before.length + item.value.length + 2 };
			}
			const next = [...lines];
			next[cursorLine] = `${before}${item.value}${after}`;
			return { lines: next, cursorLine, cursorCol: before.length + item.value.length };
		},
		shouldTriggerFileCompletion() {
			return true;
		},
	};
}

test("wrapInlineAutocompleteProvider blocks bare inline / auto-trigger and root dir leak, allows Tab", async () => {
	const base = createMockProvider();
	const explicitSignals = new WeakSet<AbortSignal>();
	const wrapped = wrapInlineAutocompleteProvider(base, {
		isExplicitTab: (signal) => explicitSignals.has(signal),
	});

	// Double wrap returns same instance and forwards triggerCharacters
	assert.equal(wrapInlineAutocompleteProvider(wrapped), wrapped);
	assert.deepEqual(wrapped.triggerCharacters, ["@"]);
	wrapped.triggerCharacters = ["@", "#"];
	assert.deepEqual(base.triggerCharacters, ["@", "#"]);

	// Bare "hello /" without explicitTab returns null without touching base (no /bin/ leak)
	const ac1 = new AbortController();
	assert.equal(await wrapped.getSuggestions(["hello /"], 0, 7, { signal: ac1.signal }), null);
	assert.equal(base.calls.length, 0);

	// Bare "hello /" with explicitTab returns all commands
	const ac2 = new AbortController();
	explicitSignals.add(ac2.signal);
	const tabRes = await wrapped.getSuggestions(["hello /"], 0, 7, { signal: ac2.signal });
	assert.ok(tabRes);
	assert.equal(tabRes.prefix, "/");
	assert.equal(tabRes.items.length, 3);
	assert.deepEqual(base.calls[base.calls.length - 1]?.lines, ["/"]);

	// "hello /si" triggers command match and applies in-place cleanly
	const ac3 = new AbortController();
	const siRes = await wrapped.getSuggestions(["hello /si"], 0, 9, { signal: ac3.signal });
	assert.ok(siRes);
	assert.equal(siRes.prefix, "/si");
	assert.deepEqual(
		siRes.items.map((i) => i.value),
		["skill:simplify"],
	);
	assert.deepEqual(wrapped.applyCompletion(["hello /si"], 0, 9, siRes.items[0]!, siRes.prefix), {
		lines: ["hello /skill:simplify "],
		cursorLine: 0,
		cursorCol: 22,
	});

	// Cloned item still completes inline cleanly
	const cloned = { ...siRes.items[0]! };
	assert.deepEqual(wrapped.applyCompletion(["hello /si world"], 0, 9, cloned, siRes.prefix), {
		lines: ["hello /skill:simplify world"],
		cursorLine: 0,
		cursorCol: 22,
	});

	// Non-matching inline "/zz" returns null rather than leaking filesystem suggestions
	const ac4 = new AbortController();
	assert.equal(await wrapped.getSuggestions(["hello /zz"], 0, 9, { signal: ac4.signal }), null);

	// Path with second "/" delegates through to file suggestions normally
	const ac5 = new AbortController();
	const pathRes = await wrapped.getSuggestions(["hello /tmp/"], 0, 11, { signal: ac5.signal });
	assert.ok(pathRes);
	assert.equal(pathRes.items[0]?.value, "/tmp/file.txt");

	// Start-of-message "/" delegates untouched to base
	const ac6 = new AbortController();
	const rootRes = await wrapped.getSuggestions(["/he"], 0, 3, { signal: ac6.signal });
	assert.ok(rootRes);
	assert.equal(rootRes.items[0]?.value, "help");
	assert.deepEqual(wrapped.applyCompletion(["/he"], 0, 3, rootRes.items[0]!, rootRes.prefix), {
		lines: ["/help "],
		cursorLine: 0,
		cursorCol: 6,
	});
});

test("expandInlineSlashInputs expands inline skills and templates safely", () => {
	const commands: ExpandableSlashCommand[] = [
		{
			name: "skill:simplify",
			source: "skill",
			path: "/home/user/.skills/simplify/SKILL.md",
			baseDir: "/home/user/.skills/simplify",
		},
		{
			name: "review",
			source: "prompt",
			path: "/home/user/.prompts/review.md",
		},
		{
			name: "settings",
			source: "extension",
		},
	];
	const files: Record<string, string> = {
		"/home/user/.skills/simplify/SKILL.md": "---\nname: simplify\n---\nReview changed code cleanly.",
		"/home/user/.prompts/review.md": "---\ndescription: review\n---\nCheck ${1:-all} for bugs $ARGUMENTS.",
	};

	const readFile = (p: string) => {
		const content = files[p];
		if (!content) throw new Error("ENOENT");
		return content;
	};

	// Inline skill with CJK punctuation + deduplication
	const skillOut = expandInlineSlashInputs(
		"请用 /skill:simplify，顺便看看 /skill:simplify",
		commands,
		{ readFile },
	);
	assert.equal(
		skillOut,
		'请用 /skill:simplify，顺便看看 /skill:simplify\n\n<skill name="simplify" location="/home/user/.skills/simplify/SKILL.md">\nReferences are relative to /home/user/.skills/simplify.\n\nReview changed code cleanly.\n</skill>',
	);

	// Inline prompt template with default arg fallback
	const promptOut = expandInlineSlashInputs("please /review src/a.ts", commands, { readFile });
	assert.equal(
		promptOut,
		'please /review src/a.ts\n\n<prompt-template name="review" location="/home/user/.prompts/review.md">\nCheck all for bugs .\n</prompt-template>',
	);

	// Leaves leading / and ! bash inputs untouched
	assert.equal(expandInlineSlashInputs("/skill:simplify foo", commands, { readFile }), "/skill:simplify foo");
	assert.equal(expandInlineSlashInputs("  /skill:simplify foo", commands, { readFile }), "  /skill:simplify foo");
	assert.equal(expandInlineSlashInputs("!echo /skill:simplify", commands, { readFile }), "!echo /skill:simplify");

	// Skips code spans, fenced blocks, paths, and attached tokens
	const ignored = [
		"Look at `/skill:simplify` and ``double `back` /review``",
		"```md",
		"/skill:simplify",
		"~~~",
		"not closed",
		"```",
		"check /skill:simplify/subdir and 你好/skill:simplify",
	].join("\n");
	assert.equal(expandInlineSlashInputs(ignored, commands, { readFile }), ignored);

	// Missing file fails open cleanly
	assert.equal(
		expandInlineSlashInputs("use /skill:simplify", commands, {
			readFile: () => {
				throw new Error("missing");
			},
		}),
		"use /skill:simplify",
	);
});
