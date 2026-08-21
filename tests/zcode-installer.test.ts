import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ZcodeInstaller } from "../src/installers/zcode-installer";

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agentwake-zcode-test-"));
}

const cleanupDirs: string[] = [];

afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createInstaller(root: string): ZcodeInstaller {
  return new ZcodeInstaller(
    "http://127.0.0.1:3199",
    path.join(root, "config.json"),
    path.join(root, "hooks"),
  );
}

function readJson(filePath: string): Record<string, any> {
  return JSON.parse(fs.readFileSync(filePath, "utf-8"));
}

describe("ZcodeInstaller", () => {
  it("creates hook config with enabled=true and installs relay script", async () => {
    const root = makeTempDir();
    cleanupDirs.push(root);
    const installer = createInstaller(root);

    await installer.install(["PermissionRequest", "Stop"]);

    const config = readJson(path.join(root, "config.json"));
    expect(config.hooks.enabled).toBe(true);
    const events = config.hooks.events;
    expect(Object.keys(events).sort()).toEqual(["PermissionRequest", "Stop"]);
    for (const group of [events.PermissionRequest[0], events.Stop[0]]) {
      // matcher must be absent (not "") — an empty-string matcher makes ZCode
      // reject the whole config file (config.file.invalid).
      expect(group.matcher).toBeUndefined();
      expect(group.hooks.length).toBe(1);
      const hook = group.hooks[0];
      expect(hook.type).toBe("command");
      expect(hook.command).toBe(path.join(root, "hooks", "zcode-hook-relay.sh"));
      expect(hook.timeoutMs).toBe(3000);
    }

    const scriptPath = path.join(root, "hooks", "zcode-hook-relay.sh");
    expect(installer.validate()).toBe(true);
    const script = fs.readFileSync(scriptPath, "utf-8");
    expect(script).toContain("curl -sk --max-time 2 -X POST http://127.0.0.1:3199/hooks/zcode");
    expect(fs.statSync(scriptPath).mode & 0o111).not.toBe(0);
  });

  it("preserves existing config content (mcp servers, foreign hooks)", async () => {
    const root = makeTempDir();
    cleanupDirs.push(root);
    const configPath = path.join(root, "config.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        mcp: { servers: { wiki: { type: "http", url: "https://example.com/mcp" } } },
        hooks: {
          events: {
            PostToolUse: [
              {
                matcher: "Write|Edit",
                hooks: [{ type: "process", command: "/usr/local/bin/node", args: ["/tmp/other.cjs"] }],
              },
            ],
          },
        },
      }),
      "utf-8",
    );

    const installer = createInstaller(root);
    await installer.install(["Stop"]);

    const config = readJson(configPath);
    expect(config.mcp.servers.wiki.url).toBe("https://example.com/mcp");
    expect(config.hooks.enabled).toBe(true);
    // Foreign hook untouched
    expect(config.hooks.events.PostToolUse[0].hooks[0].command).toBe("/usr/local/bin/node");
    // Our hook appended
    expect(config.hooks.events.Stop.length).toBe(1);
    expect(config.hooks.events.Stop[0].hooks[0].command).toContain("zcode-hook-relay.sh");
  });

  it("is idempotent: installing twice does not duplicate hook groups", async () => {
    const root = makeTempDir();
    cleanupDirs.push(root);
    const installer = createInstaller(root);

    await installer.install(["PermissionRequest"]);
    await installer.install(["PermissionRequest"]);

    const config = readJson(path.join(root, "config.json"));
    expect(config.hooks.events.PermissionRequest.length).toBe(1);
  });

  it("uninstall removes only agentwake groups and keeps other events and enabled flag", async () => {
    const root = makeTempDir();
    cleanupDirs.push(root);
    const configPath = path.join(root, "config.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        hooks: {
          enabled: true,
          events: {
            PostToolUse: [
              {
                matcher: "Write|Edit",
                hooks: [{ type: "process", command: "/usr/local/bin/node", args: ["/tmp/other.cjs"] }],
              },
            ],
          },
        },
      }),
      "utf-8",
    );

    const installer = createInstaller(root);
    await installer.install(["PermissionRequest", "Stop"]);
    await installer.uninstall();

    const config = readJson(configPath);
    expect(config.hooks.events.PermissionRequest).toBeUndefined();
    expect(config.hooks.events.Stop).toBeUndefined();
    expect(config.hooks.events.PostToolUse.length).toBe(1);
    expect(config.hooks.enabled).toBe(true);
  });

  it("uninstall is a no-op when config file does not exist", async () => {
    const root = makeTempDir();
    cleanupDirs.push(root);
    const installer = createInstaller(root);

    await expect(installer.uninstall()).resolves.toBeUndefined();
    expect(fs.existsSync(path.join(root, "config.json"))).toBe(false);
  });

  it("refuses to overwrite an unparseable config instead of clobbering it", async () => {
    const root = makeTempDir();
    cleanupDirs.push(root);
    const configPath = path.join(root, "config.json");
    const broken = "{ not valid json";
    fs.writeFileSync(configPath, broken, "utf-8");

    const installer = createInstaller(root);
    await expect(installer.install(["Stop"])).rejects.toThrow(/cannot parse ZCode config/);
    expect(fs.readFileSync(configPath, "utf-8")).toBe(broken);
  });
});
