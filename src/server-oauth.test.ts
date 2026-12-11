import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "./config.js";
import { lockOAuthEnrollment, openOAuthEnrollmentWindow, getOAuthEnrollmentStatus } from "./oauth-enrollment.js";
import { SqliteOAuthStore } from "./oauth-store.js";
import { createServer } from "./server.js";
import { DurableTaskManager } from "./durable-tasks.js";
import { writeTestDevspaceConfig } from "./test-support/config.test.js";

test("Explicit owner restriction denies Codex clients; authenticated Codex is allowed by default", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "synrex-codex-optin-"));
  const config = loadConfig(writeTestDevspaceConfig(join(root, "config"), {
    server: { publicBaseUrl: "https://owner.example.test" },
    storage: { stateDir: join(root, "state") },
    workspaces: { allowedRoots: [root] },
    logging: { level: "silent" },
  }));
  const store = new SqliteOAuthStore(config.stateDir);
  const codex = store.registerClient({
    client_name: "Codex Desktop", redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
  }, config.oauth.allowedRedirectHosts);
  const chatgpt = store.registerClient({
    client_name: "ChatGPT", redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
  }, config.oauth.allowedRedirectHosts);
  const resource = "https://owner.example.test/mcp";
  for (const [client, token] of [[codex, "codex-test-token"], [chatgpt, "chatgpt-test-token"]] as const) {
    store.saveAccessToken(createHash("sha256").update(token).digest("base64url"), {
      clientId: client.client_id, scopes: ["devspace"], resource,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
  }
  store.close();

  assert.equal(config.allowCodexMcpClients, true);
  const running = createServer({ ...config, allowCodexMcpClients: false });
  const listener = running.app.listen(0, "127.0.0.1");
  let closeOptIn: (() => Promise<void>) | undefined;
  t.after(async () => {
    await closeOptIn?.();
    await running.close();
    listener.closeAllConnections();
    await new Promise<void>((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  });
  await once(listener, "listening");
  const address = listener.address();
  assert.ok(address && typeof address !== "string");
  const call = async (token: string, method: string, userAgent = "test-client", clientInfo = "ChatGPT") => {
    const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "User-Agent": userAgent,
      },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method,
        params: method === "initialize"
          ? { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: clientInfo, version: "1.0" } }
          : {},
      }),
      signal: AbortSignal.timeout(5000),
    });
    return { status: response.status, body: await response.text() };
  };
  const blockedInit = await call("codex-test-token", "initialize");
  assert.equal(blockedInit.status, 403, blockedInit.body);
  assert.match(blockedInit.body, /Codex clients cannot use Synrex/);
  const blockedWithoutInit = await call("codex-test-token", "tools/list");
  assert.equal(blockedWithoutInit.status, 403, blockedWithoutInit.body);
  const blockedAgent = await call("chatgpt-test-token", "tools/list", "openai-codex/1.0");
  assert.equal(blockedAgent.status, 403, blockedAgent.body);
  const blockedInitialize = await call("chatgpt-test-token", "initialize", "test-client", "Codex CLI");
  assert.equal(blockedInitialize.status, 403, blockedInitialize.body);
  const allowedChatgpt = await call("chatgpt-test-token", "initialize");
  assert.equal(allowedChatgpt.status, 200, allowedChatgpt.body);
  assert.match(allowedChatgpt.body, /"serverInfo"/);
  const optIn = createServer(config);
  const optInListener = optIn.app.listen(0, "127.0.0.1");
  closeOptIn = async () => {
    await optIn.close();
    optInListener.closeAllConnections();
    await new Promise<void>((resolve, reject) => optInListener.close((error) => error ? reject(error) : resolve()));
  };
  await once(optInListener, "listening");
  const optInAddress = optInListener.address();
  assert.ok(optInAddress && typeof optInAddress !== "string");
  const override = await fetch(`http://127.0.0.1:${optInAddress.port}/mcp`, {
    method: "POST", headers: {
      Authorization: "Bearer codex-test-token", "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "Codex CLI", version: "1.0" } } }),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(override.status, 200, await override.text());
});

test("HTTP MCP enforces canonical and exact alias bearer resources", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "devspace-http-oauth-"));
  const canonical = "https://agent.example.com/mcp";
  const alias = "https://tunnel.example.com/v1/mcp/tunnel_123";
  const config = loadConfig(writeTestDevspaceConfig(join(root, "config"), {
    server: { publicBaseUrl: "https://agent.example.com" },
    storage: { stateDir: join(root, "state") },
    workspaces: { allowedRoots: [root] },
    oauth: { allowedResourceUrls: [alias] },
    logging: { level: "silent" },
  }));
  const store = new SqliteOAuthStore(config.stateDir);
  const client = store.registerClient({
    redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
  }, config.oauth.allowedRedirectHosts);
  const cases = [
    { resource: canonical, accepted: true },
    { resource: alias, accepted: true },
    { resource: `${alias}/child`, accepted: false },
    { resource: `${alias}?other=1`, accepted: false },
    { resource: "https://tunnel.example.com/v1/mcp/other", accepted: false },
  ];
  for (const { resource } of cases) {
    store.saveAccessToken(createHash("sha256").update(resource).digest("base64url"), {
      clientId: client.client_id, scopes: ["devspace"],
      expiresAt: Math.floor(Date.now() / 1000) + 3600, resource,
    });
  }
  store.close();
  const running = createServer(config);
  const listener = running.app.listen(0, "127.0.0.1");
  t.after(async () => {
    await running.close();
    listener.closeAllConnections();
    await new Promise<void>((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  });
  await once(listener, "listening");
  const address = listener.address();
  assert.ok(address && typeof address !== "string");
  for (const { resource, accepted } of cases) {
    const response: Response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resource}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "resource-test", version: "1.0.0" } },
      }),
      signal: AbortSignal.timeout(5000),
    });
    const body = await response.text();
    assert.equal(response.status, accepted ? 200 : 401, `${resource}: ${body}`);
    if (accepted) assert.match(body, /"serverInfo"/);
  }
});

test("HTTP authorization code exchange and refresh survive a service restart", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "devspace-oauth-restart-http-"));
  const publicBaseUrl = "https://stable.example.test";
  const resource = `${publicBaseUrl}/mcp`;
  const ownerToken = "owner-token-for-http-restart-test";
  const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
  const verifier = "restart-integration-verifier-01234567890123456789";
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const config = loadConfig(writeTestDevspaceConfig(join(root, "config"), {
    server: { publicBaseUrl },
    storage: { stateDir: join(root, "state") },
    workspaces: { allowedRoots: [root] },
    logging: { level: "silent" },
  }));

  let running = createServer({ ...config, oauth: { ...config.oauth, ownerToken } });
  let listener = running.app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const baseUrl = () => {
    const addr = listener.address();
    assert.ok(addr && typeof addr !== "string");
    return `http://127.0.0.1:${addr.port}`;
  };
  const stop = async () => {
    listener.closeAllConnections();
    await new Promise<void>((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
    await running.close();
  };
  t.after(async () => {
    await stop();
    await rm(root, { recursive: true, force: true });
  });

  const registration = await fetch(`${baseUrl()}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Restart test",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  assert.equal(registration.status, 201, await registration.clone().text());
  const { client_id: clientId } = await registration.json() as { client_id: string };
  assert.ok(clientId);
  lockOAuthEnrollment(config.stateDir);
  openOAuthEnrollmentWindow(config.stateDir, 10, Date.now(), { closeAfterGrant: true });

  const approval = await fetch(`${baseUrl()}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, response_type: "code",
      code_challenge: challenge, code_challenge_method: "S256",
      scope: "devspace", resource, state: "restart-state", owner_token: ownerToken,
    }),
  });
  assert.equal(approval.status, 302, await approval.clone().text());
  const redirect = new URL(approval.headers.get("location") ?? "");
  const code = redirect.searchParams.get("code");
  assert.ok(code);
  assert.equal(redirect.searchParams.get("state"), "restart-state");

  await stop();
  running = createServer({ ...config, oauth: { ...config.oauth, ownerToken } });
  listener = running.app.listen(0, "127.0.0.1");
  await once(listener, "listening");

  const rejectedPkce = await fetch(`${baseUrl()}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code", client_id: clientId, code,
      code_verifier: "wrong-verifier-012345678901234567890123456789", redirect_uri: redirectUri, resource,
    }),
  });
  assert.equal(rejectedPkce.status, 400);
  assert.equal((await rejectedPkce.json() as { error: string }).error, "invalid_grant");

  const exchange = await fetch(`${baseUrl()}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code", client_id: clientId, code,
      code_verifier: verifier, redirect_uri: redirectUri, resource,
    }),
  });
  assert.equal(exchange.status, 200, await exchange.clone().text());
  const issued = await exchange.json() as { access_token: string; refresh_token: string };
  assert.ok(issued.access_token);
  assert.ok(issued.refresh_token);
  assert.equal(getOAuthEnrollmentStatus(config.stateDir).acceptingNewConnections, true, "token delivery is not yet proven");
  const firstAuthenticated = await fetch(`${baseUrl()}/mcp`, {
    method: "POST", headers: { Authorization: `Bearer ${issued.access_token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "one-grant-test", version: "1" } } }),
  });
  assert.equal(firstAuthenticated.status, 200);
  await firstAuthenticated.text();
  assert.equal(getOAuthEnrollmentStatus(config.stateDir).acceptingNewConnections, false, "new client's authenticated request automatically closes the admin window");

  const refresh = await fetch(`${baseUrl()}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token", client_id: clientId,
      refresh_token: issued.refresh_token, resource,
    }),
  });
  assert.equal(refresh.status, 200, await refresh.clone().text());
  const rotated = await refresh.json() as { access_token: string; refresh_token: string };
  assert.ok(rotated.access_token);
  assert.notEqual(rotated.refresh_token, issued.refresh_token);

  const replay = await fetch(`${baseUrl()}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token", client_id: clientId,
      refresh_token: issued.refresh_token, resource,
    }),
  });
  assert.equal(replay.status, 200, await replay.clone().text());
  const replayed = await replay.json() as { access_token: string; refresh_token: string };
  assert.equal(replayed.access_token, rotated.access_token);
  assert.equal(replayed.refresh_token, rotated.refresh_token);
});

test("Google Connected Apps DCR stays stable and completes the callback/token/MCP flow", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "devspace-google-connected-apps-"));
  const publicBaseUrl = "https://google-oauth.example.test";
  const resource = `${publicBaseUrl}/mcp`;
  const ownerToken = "google-oauth-owner-token-for-http-test";
  const googleHosts = [
    "oauth-redirect.googleusercontent.com",
    "oauth-redirect-sandbox.googleusercontent.com",
    "oauth-redirect-test.googleusercontent.com",
  ];
  const appId = "user_bound_custom-mcp-test-app-123";
  const redirectUris = googleHosts.flatMap((host) => [
    `https://${host}/r/${appId}`,
    `https://${host}/a/${appId}`,
  ]);
  const redirectUri = redirectUris[0]!;
  const verifier = "google-connected-apps-http-verifier-01234567890123456789";
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const config = loadConfig(writeTestDevspaceConfig(join(root, "config"), {
    server: { publicBaseUrl },
    storage: { stateDir: join(root, "state") },
    workspaces: { allowedRoots: [root] },
    oauth: { allowedRedirectHosts: googleHosts },
    logging: { level: "silent" },
  }));

  const running = createServer({ ...config, oauth: { ...config.oauth, ownerToken } });
  const listener = running.app.listen(0, "127.0.0.1");
  t.after(async () => {
    await running.close();
    listener.closeAllConnections();
    await new Promise<void>((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  });
  await once(listener, "listening");
  const address = listener.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const registrationBody = {
    client_name: "Google",
    redirect_uris: redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "client_secret_post",
  };
  const register = async () => {
    const response = await fetch(`${baseUrl}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(registrationBody),
    });
    assert.equal(response.status, 201, await response.clone().text());
    return await response.json() as { client_id: string; client_secret: string };
  };
  const firstClient = await register();
  const repeatedClient = await register();
  assert.equal(repeatedClient.client_id, firstClient.client_id);
  assert.equal(repeatedClient.client_secret, firstClient.client_secret);

  const authorizationParams = new URLSearchParams({
    client_id: firstClient.client_id,
    redirect_uri: redirectUri,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "devspace",
    state: "google-connected-apps-state",
    resource,
  });
  const authorizationPage = await fetch(`${baseUrl}/authorize?${authorizationParams}`, {
    redirect: "manual",
  });
  assert.equal(authorizationPage.status, 200, await authorizationPage.clone().text());
  assert.match(await authorizationPage.text(), /<form method="post">/);

  const approval = await fetch(`${baseUrl}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      ...Object.fromEntries(authorizationParams),
      owner_token: ownerToken,
    }),
  });
  assert.equal(approval.status, 200, await approval.clone().text());
  assert.equal(approval.headers.get("cache-control"), "no-store");
  const approvalHtml = await approval.text();
  const targetMatch = approvalHtml.match(/<meta http-equiv="refresh" content="0;url=([^"]+)"/);
  assert.ok(targetMatch?.[1], "Google receives an intermediate top-level navigation document");
  const callback = new URL(targetMatch[1].replaceAll("&amp;", "&"));
  assert.equal(callback.origin, new URL(redirectUri).origin);
  assert.equal(callback.pathname, new URL(redirectUri).pathname);
  assert.equal(callback.searchParams.get("state"), "google-connected-apps-state");
  const code = callback.searchParams.get("code");
  assert.ok(code);

  const exchange = await fetch(`${baseUrl}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: repeatedClient.client_id,
      client_secret: repeatedClient.client_secret,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      resource,
    }),
  });
  assert.equal(exchange.status, 200, await exchange.clone().text());
  const tokens = await exchange.json() as { access_token: string; refresh_token: string };
  assert.ok(tokens.access_token);
  assert.ok(tokens.refresh_token);

  const initialize = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${tokens.access_token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "Google Connected Apps", version: "1" } },
    }),
  });
  assert.equal(initialize.status, 200, await initialize.clone().text());
  const initialized = await parseMcpResponseJson(initialize) as { result?: { serverInfo?: unknown; instructions?: string } };
  assert.ok(initialized.result?.serverInfo);
  assert.match(initialized.result?.instructions ?? "", /Use Synrex proactively/);
  assert.match(initialized.result?.instructions ?? "", /do not bypass client confirmations/);

  // The stable Google Connected Apps OAuth registration selects Gemini's
  // schema/result adapter on every stateless HTTP request. No separate public
  // endpoint or Tunnel is involved.
  const toolsList = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tokens.access_token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
  });
  assert.equal(toolsList.status, 200, await toolsList.clone().text());
  const listed = await parseMcpResponseJson(toolsList) as { result?: { tools?: Array<{ name?: string; description?: string; annotations?: Record<string, unknown>; inputSchema?: any; outputSchema?: any }> } };
  const tools = listed.result?.tools ?? [];
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  assert.match(byName.get("open_workspace")?.description ?? "", /Start actual work/);
  assert.match(byName.get("exec_command")?.description ?? "", /Commands are not sandboxed/);
  assert.equal(byName.get("inspect_workspace")?.annotations?.readOnlyHint, true);
  for (const name of ["read", "open_workspace", "process_status", "workflow_status", "task_get", "task_wait", "semantic_code", "show_changes", "open_host"]) {
    const annotations = byName.get(name)?.annotations;
    assert.equal(annotations?.readOnlyHint, true, name);
    assert.equal(annotations?.destructiveHint, false, name);
    assert.equal(annotations?.openWorldHint, false, name);
  }
  assert.equal(byName.get("project")?.annotations?.readOnlyHint, false);
  assert.equal(byName.get("project")?.annotations?.destructiveHint, false);
  assert.equal(byName.get("project")?.inputSchema?.properties?.args?.type, "string");
  assert.equal(byName.get("task_update")?.inputSchema?.properties?.inputResponses?.type, "string");
  assert.doesNotMatch(JSON.stringify(tools), /"anyOf"|9007199254740991|9\.00719925474099e\+15/);

  const openedResponse = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tokens.access_token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: {
      name: "open_workspace", arguments: { path: root },
    } }),
  });
  assert.equal(openedResponse.status, 200, await openedResponse.clone().text());
  const openedPayload = await parseMcpResponseJson(openedResponse) as { result?: { content?: Array<{ type?: string; text?: string }>; structuredContent?: { workspaceId?: string } } };
  const openedResult = openedPayload.result;
  assert.equal(openedResult?.content?.length, 1);
  assert.equal(openedResult?.content?.[0]?.type, "text");
  assert.ok(openedResult?.structuredContent?.workspaceId);
  assert.ok(openedResult?.content?.[0]?.text?.includes(JSON.stringify(openedResult.structuredContent)));

  const inspectedResponse = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tokens.access_token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: {
      name: "inspect_workspace", arguments: { path: root, files: [{ path: "missing-gemini-inspect-test.txt" }] },
    } }),
  });
  assert.equal(inspectedResponse.status, 200, await inspectedResponse.clone().text());
  const inspectedPayload = await parseMcpResponseJson(inspectedResponse) as { result?: { content?: Array<{ text?: string }>; structuredContent?: { workspaceId?: string; inspectionFailed?: boolean }; isError?: boolean } };
  assert.ok(inspectedPayload.result?.structuredContent?.workspaceId);
  assert.equal(inspectedPayload.result?.structuredContent?.inspectionFailed, true);
  assert.equal(inspectedPayload.result?.isError, true);
  assert.match(inspectedPayload.result?.content?.[0]?.text ?? "", /missing-gemini-inspect-test/);

  await writeFile(join(root, "gemini-fixture.txt"), "Gemini inspection fixture\n");
  const success = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tokens.access_token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: {
      name: "inspect_workspace", arguments: { path: root, files: [{ path: "gemini-fixture.txt" }] },
    } }),
  });
  assert.equal(success.status, 200, await success.clone().text());
  const successPayload = await parseMcpResponseJson(success) as any;
  assert.equal(successPayload.result.structuredContent.inspectionFailed, false);
  assert.match(successPayload.result.content[0].text, /Gemini inspection fixture/);

  // On a durable-task capable host, the initial command yield is shorter than
  // this command. The Gemini profile should retrieve the terminal result in
  // the same HTTP tool call rather than require a separate client wait.
  if (process.platform !== "win32" && new DurableTaskManager().available) {
    const command = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokens.access_token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/call", params: {
        name: "exec_command", arguments: { workspaceId: successPayload.result.structuredContent.workspaceId, cmd: "sleep 3; printf gemini-short-command-ok" },
      } }),
    });
    assert.equal(command.status, 200, await command.clone().text());
    const commandPayload = await parseMcpResponseJson(command) as any;
    assert.equal(commandPayload.result.structuredContent.running, false, JSON.stringify(commandPayload.result.structuredContent));
    assert.equal(commandPayload.result.structuredContent.exitCode, 0);
    assert.match(commandPayload.result.content[0].text, /gemini-short-command-ok/);
  }
});

async function parseMcpResponseJson(response: Response): Promise<unknown> {
  const body = await response.text();
  if (!response.headers.get("content-type")?.includes("text/event-stream")) return JSON.parse(body);
  const data = body.split(/\r?\n/).find((line) => line.startsWith("data:"))?.slice(5).trim();
  assert.ok(data, `MCP event stream did not contain a data frame: ${body.slice(0, 500)}`);
  return JSON.parse(data);
}
