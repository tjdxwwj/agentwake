import { z } from "zod";
import type { GatewayAdapter } from "../../gateway/adapter";
import { createNotifyEvent, type NotifyLevel } from "../../domain/notify-event";
import {
  forbidden,
  validateHookSourceIp,
} from "../shared/hook-common";

/**
 * ZCode hook payload (stdin JSON relayed by zcode-hook-relay.sh).
 * ZCode spreads a Claude-Code-compatible snake_case layer over its native
 * camelCase event, so hook_event_name / session_id / tool_name are always
 * present; camelCase extras (reason, requestId, riskLevel, cwd…) ride along.
 */
const zcodeHookSchema = z.object({
  hook_event_name: z.string().optional(),
  hookEventName: z.string().optional(),
  session_id: z.string().optional(),
  sessionId: z.string().optional(),
  last_assistant_message: z.string().optional(),
  stop_hook_active: z.boolean().optional(),
  tool_name: z.string().optional(),
  toolName: z.string().optional(),
  tool_use_id: z.string().optional(),
  toolCallId: z.string().optional(),
  error: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
  is_interrupt: z.boolean().optional(),
  cwd: z.string().optional(),
  reason: z.string().optional(),
  requestId: z.string().optional(),
  riskLevel: z.string().optional(),
  permission_mode: z.string().optional(),
  mode: z.string().optional(),
}).passthrough();

type ZcodeHookPayload = z.infer<typeof zcodeHookSchema>;

const HOOK_LEVEL_MAP: Record<string, NotifyLevel> = {
  PermissionRequest: "warn",
  Stop: "info",
  PostToolUseFailure: "error",
  SessionStart: "info",
};

/** Tool-flow events fire on every turn; notifying them would be pure noise. */
const IGNORED_HOOKS = new Set(["UserPromptSubmit", "PreToolUse", "PostToolUse"]);

/** Default titles when no custom title is configured. */
const DEFAULT_TITLES: Record<string, string> = {
  PermissionRequest: "ZCode: 需要你的授权",
  Stop: "ZCode: 任务完成",
  PostToolUseFailure: "ZCode: 工具调用失败",
  SessionStart: "ZCode: 会话已开始",
};

function resolveHookName(payload: ZcodeHookPayload): string {
  return payload.hook_event_name?.trim() || payload.hookEventName?.trim() || "";
}

function resolveSessionId(payload: ZcodeHookPayload): string {
  return payload.session_id || payload.sessionId || "unknown-session";
}

function buildBody(payload: ZcodeHookPayload, hookName: string): string {
  if (hookName === "PermissionRequest") {
    const tool = payload.tool_name || payload.toolName || "";
    const reason = payload.reason?.trim() || (tool ? `Tool ${tool} requires approval` : "");
    return reason || "ZCode is waiting for user approval.";
  }
  if (hookName === "PostToolUseFailure") {
    const tool = payload.tool_name || payload.toolName || "tool";
    const message =
      typeof payload.error === "string" ? payload.error.trim() : "";
    return [tool, message].filter(Boolean).join(": ") || "Tool call failed.";
  }
  if (hookName === "Stop") {
    return payload.last_assistant_message?.slice(0, 300) || "";
  }
  if (hookName === "SessionStart") {
    return payload.cwd ? `cwd: ${payload.cwd}` : "";
  }
  return "";
}

function buildDedupeKey(payload: ZcodeHookPayload, hookName: string): string {
  const messageToken = (payload.last_assistant_message ?? payload.reason ?? "").slice(0, 120);
  // tool_use_id distinguishes consecutive PermissionRequest / PostToolUseFailure
  // events within one session; fall back to requestId then message token.
  const callToken = payload.tool_use_id || payload.toolCallId || payload.requestId || "";
  return ["zcode", hookName, resolveSessionId(payload), callToken, messageToken]
    .join(":");
}

export function createZcodeHookAdapter(): GatewayAdapter {
  return {
    id: "zcode-hook-adapter",
    start(context) {
      const customTitles = context.config.zcodeEventTitles;

      context.app.post(context.config.zcodeHookPath, async (req, res) => {
        if (!validateHookSourceIp(req, context.config.allowedHookIps)) {
          forbidden(res);
          return;
        }

        const parsed = zcodeHookSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(202).json({ ok: true, accepted: false, reason: "ignored" });
          return;
        }
        const data = parsed.data;
        const hookName = resolveHookName(data);
        if (!hookName) {
          res.status(202).json({ ok: true, accepted: false, reason: "ignored" });
          return;
        }
        if (IGNORED_HOOKS.has(hookName)) {
          res.status(202).json({ ok: true, accepted: false, reason: "ignored-event" });
          return;
        }
        const level = HOOK_LEVEL_MAP[hookName];
        if (!level) {
          res.status(202).json({ ok: true, accepted: false, reason: "unknown-event" });
          return;
        }
        const title = customTitles[hookName] || DEFAULT_TITLES[hookName] || `ZCode: ${hookName}`;

        const event = createNotifyEvent({
          source: "zcode-hook",
          editor: "zcode",
          level,
          title,
          body: buildBody(data, hookName),
          dedupeKey: buildDedupeKey(data, hookName),
          meta: {
            eventName: hookName,
            sessionId: resolveSessionId(data),
            toolName: data.tool_name || data.toolName,
            requestId: data.requestId,
            riskLevel: data.riskLevel,
            permissionMode: data.permission_mode || data.mode,
            cwd: data.cwd,
            isInterrupt: data.is_interrupt,
          },
        });
        await context.emit(event);
        res.status(200).json({ ok: true, accepted: true });
      });
    },
  };
}
