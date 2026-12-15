/**
 * stream-retry: trigger pi's native auto-retry when an upstream stream closes
 * prematurely without `finish_reason` (e.g. "upstream stream closed before any
 * chunk carried finish_reason").
 *
 * Pi's built-in `isRetryableAssistantError` matches "ended without", which
 * catches pi's own "Stream ended without finish_reason" error but misses
 * gateway/upstream errors worded differently. Appending
 * `[stream ended without completion]` on `message_end` preserves the original
 * error text while letting AgentSession run its standard retry backoff and
 * recovery omission (`_omitRecoveryAttempt`).
 *
 * Config: ~/.pi/agent/stream-retry.json (optional)
 * Disable: PI_STREAM_RETRY=0
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { normalizeRetryableErrorMessage, parseConfig, type StreamRetryConfig } from "./classify.ts";

const CONFIG_FILE = "stream-retry.json";

function loadConfig(): StreamRetryConfig {
	const configPath = join(getAgentDir(), CONFIG_FILE);
	try {
		const raw = JSON.parse(readFileSync(configPath, "utf8"));
		return parseConfig(raw);
	} catch {
		return parseConfig(undefined);
	}
}

export default function (pi: ExtensionAPI) {
	if (process.env.PI_STREAM_RETRY === "0") return;

	let config = loadConfig();

	pi.on("session_start", () => {
		config = loadConfig();
	});

	pi.on("message_end", (event) => {
		if (!config.enabled) return undefined;
		const msg = event.message;
		if (msg.role !== "assistant" || msg.stopReason !== "error" || typeof msg.errorMessage !== "string") {
			return undefined;
		}
		const normalized = normalizeRetryableErrorMessage(msg.errorMessage, config.patterns);
		if (!normalized) return undefined;
		return {
			message: {
				...msg,
				errorMessage: normalized,
			},
		};
	});
}
