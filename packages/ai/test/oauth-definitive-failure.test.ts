import { expect, it } from "bun:test";
import { isDefinitiveOAuthFailure, OAuthError } from "@oh-my-pi/pi-ai/error";

// A false positive permanently disables a working credential instead of backing off.
it.each([
	['HTTP 400 invalid_grant {"error":"invalid_grant"}', true],
	["OAuth refresh failed: refresh token revoked", true],
	["unauthorized_client", true],
	// Token-endpoint 401s are WAF/auth-service blips unless the body carries an explicit dead-grant code.
	["HTTP 401 Unauthorized", false],
	[
		'OAuthError: Anthropic token refresh request failed. url=https://api.anthropic.com/v1/oauth/token; details=ProviderHttpError: HTTP request failed. status=401; url=https://api.anthropic.com/v1/oauth/token; body={"type":"error","error":{"type":"authentication_error","message":"Invalid authentication credentials"}}',
		false,
	],
	// RFC 6750 invalid_token is a bad access-token signal; refreshing can recover it.
	["invalid_token", false],
	['HTTP 401 {"error":{"type":"invalid_token"}}', false],
	["HTTP 403 Forbidden", false],
	["403 PERMISSION_DENIED: account verification required", false],
	["429 too many requests", false],
	["HTTP 503 Service Unavailable", false],
	["fetch failed: ECONNRESET", false],
	["OAuth token refresh timed out for provider: anthropic", false],
	["401 unauthorized — 429 too many requests", false],
	["502 bad gateway (was 401 upstream)", false],
] as const)("classifies OAuth refresh failure %j as definitive=%s", (message, expected) => {
	expect(isDefinitiveOAuthFailure(message)).toBe(expected);
});

it("uses a provider's typed verdict even through an error cause", () => {
	const details = { kind: "token-refresh", provider: "test", status: 400 } as const;
	const definitive = new OAuthError("opaque refresh rejection", { ...details, definitive: true });
	expect(isDefinitiveOAuthFailure(definitive)).toBe(true);
	expect(isDefinitiveOAuthFailure(new Error("wrapper", { cause: definitive }))).toBe(true);
	expect(isDefinitiveOAuthFailure(new OAuthError("opaque refresh rejection", details))).toBe(false);
});
