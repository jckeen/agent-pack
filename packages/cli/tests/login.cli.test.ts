/**
 * `agentpack login` and `agentpack tokens` against a mock registry, run through
 * the compiled CLI.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CLI_ENTRY = path.resolve(__dirname, "../dist/index.js");
const TOKEN = `agp_live_${"a".repeat(32)}`;

let server: http.Server;
let registry: string;
let home: string;
/** What the registry puts before `/cli/auth`; empty when it has no public address set. */
let verificationBase: string | undefined;

const responses: Record<string, () => unknown> = {
  "POST /api/cli/auth/init": () => ({
    deviceCode: "device",
    userCode: "AAAA-BBBB-CCCC-DDDD",
    verificationUrl: `${verificationBase ?? registry}/cli/auth`,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    interval: 1,
  }),
  "POST /api/cli/auth/poll": () => ({
    status: "complete",
    token: TOKEN,
    user: { id: "u1", username: "octo", publisherSlugs: [] },
  }),
};

beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "agentpack-login-"));
  server = http.createServer((req, res) => {
    const respond = responses[`${req.method} ${req.url}`];
    res.writeHead(respond ? 200 : 401, { "content-type": "application/json" });
    res.end(JSON.stringify(respond ? respond() : { error: "unauthorized" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  registry = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  server.close();
  await fs.rm(home, { recursive: true, force: true });
});

function run(args: string[]): Promise<{ out: string; code: number | null }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...args, "--registry", registry], {
      // An empty PATH: no xdg-open/open/rundll32, as on a server or in a container.
      env: { HOME: home, USERPROFILE: home, PATH: "", NO_COLOR: "1" },
    });
    let out = "";
    child.stdout.on("data", (chunk) => (out += String(chunk)));
    child.stderr.on("data", (chunk) => (out += String(chunk)));
    child.on("close", (code) => resolve({ out, code }));
  });
}

describe("agentpack login", () => {
  it("completes on a machine with no browser opener", async () => {
    const { out, code } = await run(["login"]);
    expect(out).toContain("AAAA-BBBB-CCCC-DDDD");
    expect(out).toContain("Logged in as octo");
    expect(out).not.toContain(TOKEN);
    expect(code).toBe(0);
  });

  it("prints a full address when the registry sends only the path", async () => {
    verificationBase = "";
    const { out } = await run(["login"]);
    verificationBase = undefined;
    expect(out).toContain(`Visit: ${registry}/cli/auth`);
  });
});

describe("agentpack tokens", () => {
  it.each([[["list"]], [["create", "--name", "ci"]], [["revoke", "some-id"]]])(
    "%j points to the web page when the registry refuses the CLI token (#280)",
    async (args) => {
      await run(["login"]);
      const { out, code } = await run(["tokens", ...args]);
      expect(out).toContain("HTTP 401");
      expect(out).toContain(`${registry}/tokens`);
      expect(code).toBe(1);
    },
  );
});
