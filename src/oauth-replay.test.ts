import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { SingleUserOAuthProvider } from "./oauth-provider.js";
import { SqliteOAuthStore } from "./oauth-store.js";

async function fixture(t: TestContext, ttl: number) {
  const stateDir = await mkdtemp(join(tmpdir(), "synrex-replay-expiry-"));
  const resource = new URL("https://example.test/mcp");
  const config = { ownerToken: "synthetic-owner-only", accessTokenTtlSeconds: ttl,
    refreshTokenTtlSeconds: 3600, scopes: ["devspace"], allowedResourceUrls: [], allowedRedirectHosts: ["chatgpt.com"] };
  let now = 1800000000000;
  t.mock.method(Date, "now", () => now);
  const seed = new SqliteOAuthStore(stateDir);
  const client = seed.registerClient({ redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"] }, config.allowedRedirectHosts);
  seed.saveRefreshToken(createHash("sha256").update("original-refresh").digest("base64url"), {
    clientId: client.client_id, scopes: ["devspace"], expiresAt: now / 1000 + 3600, resource: resource.href,
  });
  seed.close();
  let provider = new SingleUserOAuthProvider(config, resource, stateDir);
  t.after(async () => { provider.close(); await rm(stateDir, { recursive: true, force: true }); });
  return { client, resource, get provider() { return provider; }, advance(seconds: number) { now += seconds * 1000; },
    restart() { provider.close(); provider = new SingleUserOAuthProvider(config, resource, stateDir); } };
}

for (const ttl of [30, 3600]) test(`refresh replay reports remaining lifetime after restart (TTL ${ttl})`, async (t) => {
  const f = await fixture(t, ttl);
  const original = await f.provider.exchangeRefreshToken(f.client, "original-refresh", undefined, f.resource);
  f.advance(10);
  f.restart();
  const replay = await f.provider.exchangeRefreshToken(f.client, "original-refresh", undefined, f.resource);
  assert.equal(replay.access_token, original.access_token);
  assert.equal(replay.refresh_token, original.refresh_token);
  assert.equal(replay.expires_in, ttl - 10);
  assert.equal((await f.provider.verifyAccessToken(replay.access_token)).expiresAt, 1800000000 + ttl);
});

for (const age of [30, 45]) test(`expired replay rejects at age ${age} without consuming its valid refresh successor`, async (t) => {
  const f = await fixture(t, 30);
  const original = await f.provider.exchangeRefreshToken(f.client, "original-refresh", undefined, f.resource);
  f.advance(age);
  await assert.rejects(f.provider.exchangeRefreshToken(f.client, "original-refresh", undefined, f.resource), /Invalid refresh token/);
  await assert.rejects(f.provider.verifyAccessToken(original.access_token), /Invalid or expired/);
  const successor = await f.provider.exchangeRefreshToken(f.client, original.refresh_token!, undefined, f.resource);
  assert.notEqual(successor.access_token, original.access_token);
  await f.provider.verifyAccessToken(successor.access_token);
});

for (const token of ["access_token", "refresh_token"] as const) test(`refresh replay does not resurrect a revoked ${token}`, async (t) => {
  const f = await fixture(t, 30);
  const original = await f.provider.exchangeRefreshToken(f.client, "original-refresh", undefined, f.resource);
  await f.provider.revokeToken(f.client, { token: original[token]! });
  f.restart();
  await assert.rejects(f.provider.exchangeRefreshToken(f.client, "original-refresh", undefined, f.resource), /Invalid refresh token/);
});
