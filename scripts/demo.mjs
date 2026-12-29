// Disposable demo only. No host directory or model credential is required.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const dir = join(homedir(), ".devspace");
const auth = join(dir, "auth.json");
if (process.argv[2] === "password") {
  console.log(JSON.parse(readFileSync(auth, "utf8")).ownerToken);
} else {
  const port = Number(process.env.SYNREX_DEMO_PORT || 7676);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid demo port");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const config = {
    configVersion: 1,
    server: { host: "0.0.0.0", port: 7676, publicBaseUrl: "http://127.0.0.1:" + port },
    workspaces: { allowedRoots: [join(homedir(), "demo-workspace")] },
  };
  writeFileSync(join(dir, "config.jsonc"), JSON.stringify(config), { mode: 0o600 });
  if (!existsSync(auth)) {
    const ownerToken = process.env.SYNREX_DEMO_PASSWORD || randomBytes(24).toString("base64url");
    writeFileSync(auth, JSON.stringify({ ownerToken }), { flag: "wx", mode: 0o600 });
  }
  delete process.env.SYNREX_DEMO_PASSWORD;
  process.argv = [process.execPath, "/app/dist/cli.js", "serve"];
  await import("../dist/cli.js");
}
