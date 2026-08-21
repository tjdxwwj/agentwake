import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { createZcodeHookAdapter } from "../src/adapters/zcode/zcode-hook-adapter";
import { createGateway } from "../src/bootstrap";
import type { AppConfig } from "../src/config";
import type { NotifyEvent } from "../src/domain/notify-event";
import type { Notifier } from "../src/notifiers/notifier";

class CaptureNotifier implements Notifier {
  readonly id = "capture";
  events: NotifyEvent[] = [];

  async notify(event: NotifyEvent): Promise<void> {
    this.events.push(event);
  }
}

function createTestConfig(): AppConfig {
  return {
    host: "127.0.0.1",
    port: 3199,
    httpsEnabled: false,
    httpsCertPath: "certs/dev-cert.pem",
    httpsKeyPath: "certs/dev-key.pem",
    cursorHookPath: "/hooks/cursor",
    claudeHookPath: "/hooks/claude",
    zcodeHookPath: "/hooks/zcode",
    qoderLogPath: undefined,
    cursorEnabledEvents: [],
    qoderEnabledEvents: [],
    cursorAdapterEnabled: false,
    claudeAdapterEnabled: false,
    zcodeAdapterEnabled: true,
    qoderAdapterEnabled: false,
    dedupeWindowMs: 1000,
    rateLimitWindowMs: 1000,
    rateLimitMaxEvents: 20,
    webRootPath: "web",
    wsPath: "/ws",
    vapidPublicKey: undefined,
    vapidPrivateKey: undefined,
    vapidSubject: "mailto:test@example.com",
    allowedHookIps: [],
    dingtalkWebhook: undefined,
    dingtalkSecret: undefined,
    feishuWebhook: undefined,
    feishuSecret: undefined,
    wecomWebhook: undefined,
    desktopEnabled: false,
    pwaEnabled: false,
    dingtalkEnabled: false,
    feishuEnabled: false,
    wecomEnabled: false,
    claudeEventTitles: {},
    zcodeEventTitles: {},
  };
}

describe("zcode hook adapter", () => {
  const cleanup: Array<() => Promise<void>> = [];

  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((fn) => fn()));
  });

  async function startGateway(config = createTestConfig()) {
    const notifier = new CaptureNotifier();
    const gateway = createGateway(config, {
      notifiers: [notifier],
      adapters: [createZcodeHookAdapter()],
    });
    await gateway.start();
    cleanup.push(() => gateway.stop());
    return { gateway, notifier };
  }

  it("notifies warn on PermissionRequest with tool context", async () => {
    const { gateway, notifier } = await startGateway();

    const res = await request(gateway.app).post("/hooks/zcode").send({
      hook_event_name: "PermissionRequest",
      session_id: "sess-1",
      tool_name: "Bash",
      tool_use_id: "call-1",
      reason: "Tool Bash requires approval",
      permission_mode: "default",
      requestId: "req-1",
      riskLevel: "high",
      cwd: "/tmp/project",
    });

    expect(res.status).toBe(200);
    expect(res.body?.accepted).toBe(true);
    expect(notifier.events.length).toBe(1);
    const event = notifier.events[0]!;
    expect(event.source).toBe("zcode-hook");
    expect(event.editor).toBe("zcode");
    expect(event.level).toBe("warn");
    expect(event.title).toBe("ZCode: 需要你的授权");
    expect(event.body).toBe("Tool Bash requires approval");
    expect(event.meta?.toolName).toBe("Bash");
    expect(event.meta?.riskLevel).toBe("high");
  });

  it("notifies info on Stop with assistant message preview", async () => {
    const { gateway, notifier } = await startGateway();

    const res = await request(gateway.app).post("/hooks/zcode").send({
      hook_event_name: "Stop",
      session_id: "sess-1",
      last_assistant_message: "任务已完成，共修改 3 个文件。",
    });

    expect(res.status).toBe(200);
    expect(notifier.events.length).toBe(1);
    const event = notifier.events[0]!;
    expect(event.level).toBe("info");
    expect(event.title).toBe("ZCode: 任务完成");
    expect(event.body).toContain("任务已完成");
  });

  it("notifies error on PostToolUseFailure with tool and error message", async () => {
    const { gateway, notifier } = await startGateway();

    const res = await request(gateway.app).post("/hooks/zcode").send({
      hook_event_name: "PostToolUseFailure",
      session_id: "sess-1",
      tool_name: "Bash",
      tool_use_id: "call-2",
      error: "command exited with code 1",
      is_interrupt: false,
    });

    expect(res.status).toBe(200);
    expect(notifier.events.length).toBe(1);
    const event = notifier.events[0]!;
    expect(event.level).toBe("error");
    expect(event.title).toBe("ZCode: 工具调用失败");
    expect(event.body).toBe("Bash: command exited with code 1");
  });

  it("notifies info on SessionStart with cwd body", async () => {
    const { gateway, notifier } = await startGateway();

    const res = await request(gateway.app).post("/hooks/zcode").send({
      hook_event_name: "SessionStart",
      session_id: "sess-2",
      cwd: "/tmp/project",
    });

    expect(res.status).toBe(200);
    expect(notifier.events.length).toBe(1);
    expect(notifier.events[0]?.title).toBe("ZCode: 会话已开始");
    expect(notifier.events[0]?.body).toBe("cwd: /tmp/project");
  });

  it("ignores noisy tool-flow events (UserPromptSubmit/PreToolUse/PostToolUse)", async () => {
    const { gateway, notifier } = await startGateway();

    for (const eventName of ["UserPromptSubmit", "PreToolUse", "PostToolUse"]) {
      const res = await request(gateway.app).post("/hooks/zcode").send({
        hook_event_name: eventName,
        session_id: "sess-1",
        tool_name: "Read",
      });
      expect(res.status).toBe(202);
      expect(res.body?.reason).toBe("ignored-event");
    }

    expect(notifier.events.length).toBe(0);
  });

  it("ignores unknown event names and payloads without event name", async () => {
    const { gateway, notifier } = await startGateway();

    const unknown = await request(gateway.app)
      .post("/hooks/zcode")
      .send({ hook_event_name: "SubagentStop", session_id: "s" });
    expect(unknown.status).toBe(202);
    expect(unknown.body?.reason).toBe("unknown-event");

    const noEvent = await request(gateway.app)
      .post("/hooks/zcode")
      .send({ session_id: "s" });
    expect(noEvent.status).toBe(202);
    expect(noEvent.body?.reason).toBe("ignored");

    expect(notifier.events.length).toBe(0);
  });

  it("applies custom title from zcodeEventTitles", async () => {
    const config = createTestConfig();
    config.zcodeEventTitles = { PermissionRequest: "ZCode 等待审批！" };
    const { gateway, notifier } = await startGateway(config);

    const res = await request(gateway.app).post("/hooks/zcode").send({
      hook_event_name: "PermissionRequest",
      session_id: "sess-1",
      tool_name: "Bash",
      tool_use_id: "call-3",
    });

    expect(res.status).toBe(200);
    expect(notifier.events[0]?.title).toBe("ZCode 等待审批！");
  });

  it("falls back to camelCase hookEventName when snake_case is absent", async () => {
    const { gateway, notifier } = await startGateway();

    const res = await request(gateway.app).post("/hooks/zcode").send({
      hookEventName: "Stop",
      sessionId: "sess-camel",
    });

    expect(res.status).toBe(200);
    expect(notifier.events.length).toBe(1);
    expect(notifier.events[0]?.meta?.sessionId).toBe("sess-camel");
  });

  it("does not register route when zcode adapter is disabled in config", async () => {
    const config = createTestConfig();
    config.zcodeAdapterEnabled = false;
    const notifier = new CaptureNotifier();
    const gateway = createGateway(config, {
      notifiers: [notifier],
    });
    await gateway.start();
    cleanup.push(() => gateway.stop());

    const res = await request(gateway.app)
      .post("/hooks/zcode")
      .send({ hook_event_name: "Stop" });
    expect(res.status).toBe(404);
  });

  it("rejects requests from non-allowed ips when allowlist is set", async () => {
    const config = createTestConfig();
    config.allowedHookIps = ["10.0.0.1"];
    const { gateway, notifier } = await startGateway(config);

    const res = await request(gateway.app).post("/hooks/zcode").send({
      hook_event_name: "Stop",
      session_id: "sess-1",
    });

    expect(res.status).toBe(403);
    expect(notifier.events.length).toBe(0);
  });
});
