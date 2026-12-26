
import { randomBytes } from "node:crypto";

import type { FileMailMessage } from "./file-mailbox.js";

/**
 * 队友之间除了纯文本，还走几种结构化消息。
 *
 * 它们都带一个 requestId，应答回来时原样带回，Lead 才能把应答和自己发出的那条请求
 * 对上号：同时向三个队友发关闭请求时，三条应答不靠 ID 是分不清谁是谁的。
 */
export const MSG_TEXT = "text";
export const MSG_SHUTDOWN_REQUEST = "shutdown_request";
export const MSG_SHUTDOWN_RESPONSE = "shutdown_response";
export const MSG_PLAN_APPROVAL_REQUEST = "plan_approval_request";
export const MSG_PLAN_APPROVAL_RESPONSE = "plan_approval_response";

/** 关闭消息的文本前缀，旧版本拉起的窗格队友仍按这个前缀识别。 */
export const SHUTDOWN_PREFIX = "[shutdown]";

/**
 * 生成请求标识。用随机串而不是自增序号，因为请求可能由不同进程里的队友发起，
 * 自增序号跨进程会撞。
 */
export function newRequestId(): string {
  return `req-${randomBytes(8).toString("hex")}`;
}

function typed(
  from: string,
  type: string,
  requestId: string,
  text: string,
  approve?: boolean
): FileMailMessage {
  return {
    from,
    text,
    timestamp: new Date().toISOString(),
    type,
    requestId,
    ...(approve === undefined ? {} : { approve }),
  };
}

/** 关闭请求。text 里放原因，队友要拿它判断该不该同意。 */
export function shutdownRequest(from: string, reason = ""): FileMailMessage {
  const why = reason || "team is wrapping up";
  return typed(from, MSG_SHUTDOWN_REQUEST, newRequestId(), `${SHUTDOWN_PREFIX} ${why}`);
}

/** 队友对关闭请求的答复。 */
export function shutdownResponse(
  from: string,
  requestId: string,
  approve: boolean,
  reason = ""
): FileMailMessage {
  return typed(from, MSG_SHUTDOWN_RESPONSE, requestId, reason, approve);
}

/** 计划审批请求，text 是计划全文。 */
export function planApprovalRequest(from: string, plan: string): FileMailMessage {
  return typed(from, MSG_PLAN_APPROVAL_REQUEST, newRequestId(), plan);
}

/** 审批结果，驳回时 feedback 说明哪里要改。 */
export function planApprovalResponse(
  from: string,
  requestId: string,
  approve: boolean,
  feedback = ""
): FileMailMessage {
  return typed(from, MSG_PLAN_APPROVAL_RESPONSE, requestId, feedback, approve);
}

/**
 * 判断消息是不是关闭请求。
 *
 * 除了看 type，还认 "[shutdown]" 文本前缀：窗格队友是独立进程，可能是旧版本启动的；
 * 而且用户手动往信箱里塞一行也该管用。
 */
export function isShutdownRequest(m: FileMailMessage): boolean {
  if (m.type === MSG_SHUTDOWN_REQUEST) return true;
  return (m.text ?? "").trim().startsWith(SHUTDOWN_PREFIX);
}

/**
 * 应答是否为同意。字段缺省时按不同意处理，
 * 宁可让 Lead 多等一轮，也不能把没表态当成点头。
 */
export function approved(m: FileMailMessage): boolean {
  return m.approve === true;
}
