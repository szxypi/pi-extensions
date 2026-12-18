/**
 * inline-slash: Claude Code-style inline `/` command autocomplete for pi.
 *
 * Allows typing `/<query>` after text (separated by whitespace) or on subsequent
 * lines to trigger slash-command and skill completion without leaving the editor,
 * suppresses bare `"text /"` popups (and root `/` filesystem fallback), and expands
 * inline `/skill:<name>` and prompt template `/<name>` tokens on submit.
 *
 * Opt out with PI_INLINE_SLASH=0 (and automatically skipped in pi-subagents children).
 */

import { readFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { stripFrontmatter } from "@earendil-works/pi-coding-agent";
import { Editor } from "@earendil-works/pi-tui";
import {
	type ExpandableSlashCommand,
	expandInlineSlashInputs,
	extractInlineSlashToken,
	isInlineSlashTriggerChar,
	isStartOfMessageSlash,
	wrapInlineAutocompleteProvider,
} from "./inline-slash.ts";

interface InlineSlashHooks {
	enabled: boolean;
	explicitTabSignals: WeakSet<AbortSignal>;
	extractToken: typeof extractInlineSlashToken;
	isTriggerChar: typeof isInlineSlashTriggerChar;
	isStartSlash: typeof isStartOfMessageSlash;
}

interface EditorStateLike {
	lines: string[];
	cursorLine: number;
	cursorCol: number;
}

interface EditorPatchTarget {
	state: EditorStateLike;
	autocompleteState: "regular" | "force" | null;
	autocompletePrefix: string;
	onChange?: (text: string) => void;
	getText(): string;
	tryTriggerAutocomplete(explicitTab?: boolean): void;
	applySelectedCompletion(): boolean;
	isInSlashCommandContext(textBeforeCursor: string): boolean;
	isInSlashCommandNameContext(textBeforeCursor: string): boolean;
	insertCharacter(char: string, skipUndoCoalescing?: boolean): void;
	confirmAutocomplete(): "none" | "applied" | "submit";
	runAutocompleteRequest(
		requestId: number,
		controller: AbortController,
		snapshotText: string,
		snapshotLine: number,
		snapshotCol: number,
		options: { force: boolean; explicitTab: boolean },
	): Promise<void>;
}

const PATCHED_SYMBOL = Symbol.for("pi-extensions.inline-slash.editor-patched");
const HOOKS_SYMBOL = Symbol.for("pi-extensions.inline-slash.hooks");

function isExtensionDisabled(): boolean {
	return process.env.PI_INLINE_SLASH === "0" || process.env.PI_SUBAGENT_CHILD === "1";
}

function getHooks(): InlineSlashHooks {
	const store = globalThis as unknown as Record<symbol, InlineSlashHooks | undefined>;
	let hooks = store[HOOKS_SYMBOL];
	if (!hooks) {
		hooks = {
			enabled: !isExtensionDisabled(),
			explicitTabSignals: new WeakSet<AbortSignal>(),
			extractToken: extractInlineSlashToken,
			isTriggerChar: isInlineSlashTriggerChar,
			isStartSlash: isStartOfMessageSlash,
		};
		store[HOOKS_SYMBOL] = hooks;
	} else {
		hooks.extractToken = extractInlineSlashToken;
		hooks.isTriggerChar = isInlineSlashTriggerChar;
		hooks.isStartSlash = isStartOfMessageSlash;
	}
	return hooks;
}

function installEditorPatches(hooks: InlineSlashHooks): void {
	const proto = Editor.prototype as unknown as EditorPatchTarget & Record<symbol, boolean | undefined>;
	if (proto[PATCHED_SYMBOL]) {
		return;
	}
	proto[PATCHED_SYMBOL] = true;

	const origIsInSlashCommandContext = proto.isInSlashCommandContext;
	const origIsInSlashCommandNameContext = proto.isInSlashCommandNameContext;
	const origInsertCharacter = proto.insertCharacter;
	const origConfirmAutocomplete = proto.confirmAutocomplete;
	const origRunAutocompleteRequest = proto.runAutocompleteRequest;

	proto.isInSlashCommandContext = function (this: EditorPatchTarget, textBeforeCursor: string): boolean {
		if (origIsInSlashCommandContext.call(this, textBeforeCursor)) {
			return true;
		}
		if (!hooks.enabled) {
			return false;
		}
		return (
			hooks.extractToken(this.state.lines, this.state.cursorLine, textBeforeCursor, {
				requireQuery: true,
			}) !== null
		);
	};

	proto.isInSlashCommandNameContext = function (this: EditorPatchTarget, textBeforeCursor: string): boolean {
		if (origIsInSlashCommandNameContext.call(this, textBeforeCursor)) {
			return true;
		}
		if (!hooks.enabled) {
			return false;
		}
		return (
			hooks.extractToken(this.state.lines, this.state.cursorLine, textBeforeCursor, {
				requireQuery: false,
			}) !== null
		);
	};

	proto.insertCharacter = function (this: EditorPatchTarget, char: string, skipUndoCoalescing?: boolean): void {
		const wasAutocompleteOpen = Boolean(this.autocompleteState);
		origInsertCharacter.call(this, char, skipUndoCoalescing);
		if (!hooks.enabled || wasAutocompleteOpen || this.autocompleteState || !hooks.isTriggerChar(char)) {
			return;
		}
		const currentLine = this.state.lines[this.state.cursorLine] ?? "";
		const beforeCursor = currentLine.slice(0, this.state.cursorCol);
		if (hooks.extractToken(this.state.lines, this.state.cursorLine, beforeCursor, { requireQuery: true })) {
			this.tryTriggerAutocomplete();
		}
	};

	proto.confirmAutocomplete = function (this: EditorPatchTarget): "none" | "applied" | "submit" {
		if (hooks.enabled) {
			const currentLine = this.state.lines[this.state.cursorLine] ?? "";
			const beforeCursor = currentLine.slice(0, this.state.cursorCol);
			const isInline =
				!hooks.isStartSlash(this.state.lines, this.state.cursorLine, beforeCursor) &&
				this.autocompletePrefix.startsWith("/") &&
				!this.autocompletePrefix.slice(1).includes("/") &&
				hooks.extractToken(this.state.lines, this.state.cursorLine, beforeCursor, {
					requireQuery: false,
				}) !== null;
			if (isInline) {
				if (!this.applySelectedCompletion()) {
					return "none";
				}
				this.onChange?.(this.getText());
				return "applied";
			}
		}
		return origConfirmAutocomplete.call(this);
	};

	proto.runAutocompleteRequest = function (
		this: EditorPatchTarget,
		requestId: number,
		controller: AbortController,
		snapshotText: string,
		snapshotLine: number,
		snapshotCol: number,
		options: { force: boolean; explicitTab: boolean },
	): Promise<void> {
		if (hooks.enabled && options?.explicitTab && controller?.signal) {
			hooks.explicitTabSignals.add(controller.signal);
		}
		return origRunAutocompleteRequest.call(
			this,
			requestId,
			controller,
			snapshotText,
			snapshotLine,
			snapshotCol,
			options,
		);
	};
}

export default function (pi: ExtensionAPI) {
	const hooks = getHooks();
	hooks.enabled = !isExtensionDisabled();

	if (!hooks.enabled) {
		return;
	}

	installEditorPatches(hooks);

	let providerRegistered = false;

	pi.on("session_start", (_event, ctx) => {
		if (!hooks.enabled || !ctx.hasUI || providerRegistered) {
			return;
		}
		providerRegistered = true;
		ctx.ui.addAutocompleteProvider((current) =>
			wrapInlineAutocompleteProvider(current, {
				isExplicitTab: (signal) => hooks.explicitTabSignals.has(signal),
			}),
		);
	});

	pi.on("input", (event) => {
		if (!hooks.enabled) {
			return { action: "continue" };
		}
		const commands: ExpandableSlashCommand[] = pi.getCommands().map((cmd) => ({
			name: cmd.name,
			source: cmd.source,
			path: cmd.sourceInfo?.path,
			baseDir: cmd.sourceInfo?.baseDir,
		}));
		const expanded = expandInlineSlashInputs(event.text, commands, {
			readFile: (path) => readFileSync(path, "utf-8"),
			stripFrontmatter,
		});
		if (expanded !== event.text) {
			return { action: "transform", text: expanded, images: event.images };
		}
		return { action: "continue" };
	});
}
