/**
 * Pure classification and normalization for premature upstream stream-close
 * errors that pi's built-in `isRetryableAssistantError` does not recognize.
 */

export const RETRY_MARKER = "[stream ended without completion]";

export interface StreamRetryConfig {
	enabled: boolean;
	patterns: RegExp[];
}

export const DEFAULT_RETRYABLE_PATTERNS: readonly RegExp[] = [
	/\bupstream\s+stream\s+closed\b/i,
	/\bstream\s+closed\s+before\b/i,
	/\bbefore\s+any\s+chunk\s+carried\s+finish_reason\b/i,
	/\bstream\s+(?:ended|closed)\s+(?:prematurely|unexpectedly)\b/i,
	/\bstream\b[^\n]*\b(?:missing|without|before)\b[^\n]*\bfinish_reason\b/i,
];

export const NON_RETRYABLE_EXCLUSION_PATTERNS: readonly RegExp[] = [
	// Quota, billing, and subscription usage limits.
	/\b(?:GoUsageLimitError|FreeUsageLimitError|insufficient_quota|out of budget|quota exceeded|billing|Monthly usage limit reached|available balance|usage_limit_reached)\b/i,
	/"code"\s*:\s*"?1308(?![0-9])/i,
	// Context overflow and request-size limits (handled by compaction, not retry).
	/prompt (?:is )?too long|prompt exceeds max length|exceeds (?:the )?(?:model'?s )?(?:maximum )?context (?:window|length)|context[_ ]length[_ ]exceeded|request_too_large|too many tokens|decoded body exceeds \d+ bytes/i,
	// Explicit deterministic client, auth, and content-policy failures.
	/^(?:[\w -]+ API error \()?(?:400|401|403|404|413|422)(?:\)?\s*:|\s+status code\b)/i,
	/\b(?:invalid_request_error|authentication_error|permission_error|content_filter|TOS_VIOLATION)\b/i,
];

const MAX_CUSTOM_PATTERN_LENGTH = 256;

export function parseConfig(raw: unknown): StreamRetryConfig {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return { enabled: true, patterns: [] };
	}
	const record = raw as Record<string, unknown>;
	const enabled = typeof record.enabled === "boolean" ? record.enabled : true;
	const patterns: RegExp[] = [];
	if (Array.isArray(record.patterns)) {
		for (const item of record.patterns) {
			if (typeof item !== "string") continue;
			const trimmed = item.trim();
			if (!trimmed || trimmed.length > MAX_CUSTOM_PATTERN_LENGTH) continue;
			try {
				patterns.push(new RegExp(trimmed, "i"));
			} catch {
				// Skip invalid regexes so malformed user config never disables retry.
			}
		}
	}
	return { enabled, patterns };
}

export function normalizeRetryableErrorMessage(
	errorMessage: string,
	extraPatterns?: readonly RegExp[],
): string | undefined {
	if (!errorMessage || !errorMessage.trim()) return undefined;
	if (errorMessage.includes(RETRY_MARKER) || /\bended without\b/i.test(errorMessage)) {
		return undefined;
	}
	if (NON_RETRYABLE_EXCLUSION_PATTERNS.some((pattern) => pattern.test(errorMessage))) {
		return undefined;
	}
	const matchesDefault = DEFAULT_RETRYABLE_PATTERNS.some((pattern) => pattern.test(errorMessage));
	const matchesExtra = extraPatterns?.some((pattern) => pattern.test(errorMessage)) ?? false;
	if (!matchesDefault && !matchesExtra) return undefined;
	return `${errorMessage.trimEnd()} ${RETRY_MARKER}`;
}
