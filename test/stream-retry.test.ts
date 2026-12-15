import assert from "node:assert/strict";
import { test } from "node:test";
import {
	RETRY_MARKER,
	normalizeRetryableErrorMessage,
	parseConfig,
} from "../extensions/stream-retry/classify.ts";

test("normalizes exact upstream stream closed before finish_reason error", () => {
	const original = "upstream stream closed before any chunk carried finish_reason";
	assert.equal(
		normalizeRetryableErrorMessage(original),
		`${original} ${RETRY_MARKER}`,
	);
});

test("normalizes related premature stream-close variants", () => {
	const variants = [
		"stream closed before response.completed",
		"Gateway error: stream closed unexpectedly mid-turn",
		"stream ended prematurely while reading SSE",
		"response failed before any chunk carried finish_reason",
		"SSE stream terminated missing finish_reason",
	];
	for (const err of variants) {
		const out = normalizeRetryableErrorMessage(err);
		assert.equal(out, `${err} ${RETRY_MARKER}`, `expected match for: ${err}`);
	}
});

test("is idempotent and skips errors already matching ended without", () => {
	const first = normalizeRetryableErrorMessage("upstream stream closed before any chunk carried finish_reason");
	assert.ok(first);
	assert.equal(normalizeRetryableErrorMessage(first), undefined);
	assert.equal(normalizeRetryableErrorMessage("Stream ended without finish_reason"), undefined);
	assert.equal(normalizeRetryableErrorMessage("provider stream ended without EOS"), undefined);
});

test("excludes quota, overflow, and deterministic client/auth/policy errors", () => {
	const nonRetryable = [
		"",
		"   \n\t ",
		"429 insufficient_quota: upstream stream closed",
		'{"error":{"code":"1308","message":"quota limit; stream closed before completion"}}',
		"usage_limit_reached: stream closed unexpectedly",
		"GoUsageLimitError: stream ended prematurely",
		"prompt is too long: stream closed before finish_reason",
		"context_length_exceeded: upstream stream closed",
		"400: invalid_request_error before any chunk carried finish_reason",
		"OpenAI API error (401): authentication_error upstream stream closed",
		"403 permission_error: TOS_VIOLATION stream closed unexpectedly",
		"404 status code (no body) stream ended prematurely",
		"422: content_filter triggered before finish_reason",
	];
	const extra = [/custom_transient_close/i];
	for (const err of nonRetryable) {
		assert.equal(
			normalizeRetryableErrorMessage(err, extra),
			undefined,
			`expected exclusion for: ${err}`,
		);
	}
});

test("parseConfig handles defaults, disabled state, custom patterns, and invalid inputs", () => {
	assert.deepEqual(parseConfig(undefined), { enabled: true, patterns: [] });
	assert.deepEqual(parseConfig(null), { enabled: true, patterns: [] });
	assert.deepEqual(parseConfig(["bad"]), { enabled: true, patterns: [] });

	const disabled = parseConfig({ enabled: false, patterns: ["foo"] });
	assert.equal(disabled.enabled, false);
	assert.equal(disabled.patterns.length, 1);

	const tooLong = "a".repeat(257);
	const custom = parseConfig({
		patterns: ["custom_gateway_drop", "[invalid(", 123, "   ", tooLong],
	});
	assert.equal(custom.enabled, true);
	assert.equal(custom.patterns.length, 1);
	assert.equal(
		normalizeRetryableErrorMessage("proxy returned custom_gateway_drop", custom.patterns),
		`proxy returned custom_gateway_drop ${RETRY_MARKER}`,
	);
	assert.equal(normalizeRetryableErrorMessage("unrelated 500 error", custom.patterns), undefined);
});
