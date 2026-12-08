import assert from "node:assert/strict";
import { test } from "node:test";
import type { Express, Request, Response, RequestHandler } from "express";
import { createConsoleSession, registerSynrexConsole } from "./console-router.js";
import type { ServerConfig } from "./config.js";

test("delivery's registered auth and CSRF handlers reject requests before touching runtime (no socket)", async () => {
  const routes = new Map<string, RequestHandler[]>();
  const app = { use() {}, patch() {}, delete() {}, get(path: string, ...handlers: RequestHandler[]) { routes.set(`GET ${path}`, handlers); },
    post(path: string, ...handlers: RequestHandler[]) { routes.set(`POST ${path}`, handlers); } } as unknown as Express;
  const ownerToken = "test-owner", origin = "https://owner.test";
  const handle = registerSynrexConsole(app, { stateDir: "/tmp/unused-delivery-test", publicBaseUrl: origin, oauth: { ownerToken } } as ServerConfig);
  try {
    for (const action of ["preview", "export-patch", "merge", "cleanup"]) {
      const method = action === "preview" ? "GET" : "POST";
      const handlers = routes.get(`${method} /console/api/workflows/runs/:runId/delivery/${action}`)!;
      assert.ok(handlers);
      for (const authorized of [false, true]) {
        let status = 200, passed = false;
        const headers: Record<string, string> = { origin: "https://evil.test" };
        if (authorized) headers.cookie = `rev_console=${createConsoleSession(ownerToken)}`;
        const req = { header: (name: string) => headers[name], is: () => "application/json", params: { runId: "wfr_test" } } as unknown as Request;
        const res = { setHeader() {}, status(code: number) { status = code; return this; }, json() { return this; } } as unknown as Response;
        handlers[0]!(req, res, () => { passed = true; });
        if (passed) await handlers.at(-1)!(req, res, () => {});
        assert.equal(status, authorized ? 403 : 401);
      }
    }
  } finally { handle.close(); }
});
