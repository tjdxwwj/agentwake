import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const RELAY_MARKER = "agentwake";

function defaultConfigPath(): string {
  return path.join(os.homedir(), ".zcode", "cli", "config.json");
}

function defaultScriptDir(): string {
  return path.join(os.homedir(), ".agentwake", "hooks");
}

/**
 * Installs AgentWake relay hooks into ZCode's user config
 * (`~/.zcode/cli/config.json` → `hooks.events.<Event>`).
 *
 * ZCode hook facts this installer relies on:
 * - Configuration-file hooks only run when `hooks.enabled` is `true`.
 * - Supported events: SessionStart, UserPromptSubmit, PreToolUse,
 *   PermissionRequest, PostToolUse, PostToolUseFailure, Stop.
 * - `type: "command"` hooks accept `command` / `shell` / `timeout` (seconds) /
 *   `timeoutMs` (milliseconds); mixing in other fields drops the hook.
 * - Hooks run inline in the session, so the relay script must background the
 *   HTTP call and exit 0 immediately.
 */
export class ZcodeInstaller {
  private scriptPath: string;

  constructor(
    private gatewayUrl: string,
    private configPath = defaultConfigPath(),
    scriptDir = defaultScriptDir(),
  ) {
    this.scriptPath = path.join(scriptDir, "zcode-hook-relay.sh");
  }

  async install(events: string[]): Promise<void> {
    this.installScript();
    const config = this.readConfig();
    if (!config.hooks || typeof config.hooks !== "object") {
      config.hooks = {};
    }
    const hooks = config.hooks as Record<string, unknown>;
    // Configuration-file hooks are disabled unless explicitly enabled.
    hooks.enabled = true;
    if (!hooks.events || typeof hooks.events !== "object") {
      hooks.events = {};
    }
    const hookEvents = hooks.events as Record<string, Array<Record<string, unknown>>>;

    for (const event of events) {
      if (!Array.isArray(hookEvents[event])) {
        hookEvents[event] = [];
      }
      const exists = hookEvents[event].some((group) => this.isRelayHookGroup(group));
      if (!exists) {
        hookEvents[event].push(this.createHookGroup());
      }
    }

    this.writeConfig(config);
  }

  async uninstall(): Promise<void> {
    if (!fs.existsSync(this.configPath)) {
      return;
    }
    const config = this.readConfig();
    const hooks = config.hooks as Record<string, unknown> | undefined;
    const hookEvents = hooks?.events as Record<string, Array<Record<string, unknown>>> | undefined;
    if (!hookEvents) {
      return;
    }

    for (const event of Object.keys(hookEvents)) {
      if (!Array.isArray(hookEvents[event])) {
        continue;
      }
      hookEvents[event] = hookEvents[event].filter(
        (group) => !this.isRelayHookGroup(group),
      );
      if (hookEvents[event].length === 0) {
        delete hookEvents[event];
      }
    }
    // Leave `hooks.enabled` untouched: other config-file hooks may depend on it.

    this.writeConfig(config);
  }

  validate(): boolean {
    return fs.existsSync(this.scriptPath);
  }

  private installScript(): void {
    const dir = path.dirname(this.scriptPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    // Use -sk flag for curl to handle self-signed HTTPS certs
    const script = `#!/bin/bash
# ${RELAY_MARKER}
INPUT=$(cat)
nohup curl -sk --max-time 2 -X POST ${this.gatewayUrl}/hooks/zcode \\
  -H "Content-Type: application/json" \\
  -d "$INPUT" \\
  >/dev/null 2>&1 &
exit 0
`;
    fs.writeFileSync(this.scriptPath, script);
    fs.chmodSync(this.scriptPath, 0o755);
  }

  private createHookGroup(): Record<string, unknown> {
    return {
      // matcher must be OMITTED for match-all: ZCode rejects the whole config
      // file when matcher is present but shorter than 1 character.
      hooks: [
        {
          type: "command",
          command: this.scriptPath,
          timeoutMs: 3000,
        },
      ],
    };
  }

  private isRelayHookGroup(group: Record<string, unknown>): boolean {
    const hooks = group.hooks as Array<Record<string, unknown>> | undefined;
    if (!Array.isArray(hooks)) {
      return false;
    }
    return hooks.some(
      (h) => typeof h.command === "string" && h.command.includes("agentwake"),
    );
  }

  private readConfig(): Record<string, any> {
    if (!fs.existsSync(this.configPath)) {
      return {};
    }
    const raw = fs.readFileSync(this.configPath, "utf-8");
    try {
      return JSON.parse(raw);
    } catch (error) {
      // Never overwrite an unparseable config — it holds MCP servers and other
      // user state that would be lost on write.
      throw new Error(
        `cannot parse ZCode config at ${this.configPath}: ${String((error as Error).message)}`,
      );
    }
  }

  private writeConfig(config: Record<string, any>): void {
    const dir = path.dirname(this.configPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(this.configPath, JSON.stringify(config, null, 2));
  }
}
