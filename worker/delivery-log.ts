import type { Env } from "./env";
import type { DeliveryLog } from "../shared/types";
import { uuid } from "./crypto";

/** One attempt to hand a stored message to somewhere else. Kept per attempt, so a replay never hides what happened first. */
export type LogEntry = Omit<DeliveryLog, "id" | "created_at"> & { message_id: string };

/** Never throws: failing to write the history must not turn a delivery into an error. */
export async function logDelivery(env: Env, e: LogEntry): Promise<void> {
  try {
    await env.DB.prepare(
      "INSERT INTO delivery_logs (id, message_id, target_id, type, name, status_code, success, response_snippet, attempt_type, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(uuid(), e.message_id, e.target_id, e.type, e.name.slice(0, 200), e.status_code, e.success ? 1 : 0, e.response_snippet?.slice(0, 500) ?? null, e.attempt_type, Date.now())
      .run();
  } catch (err) {
    console.error("couldn't log a delivery", err);
  }
}

/** The newest attempts for one message. */
export async function deliveryLogs(env: Env, messageId: string): Promise<DeliveryLog[]> {
  const rows = (await env.DB.prepare(
    "SELECT id, target_id, type, name, status_code, success, response_snippet, attempt_type, created_at FROM delivery_logs WHERE message_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 50",
  ).bind(messageId).all<Omit<DeliveryLog, "success"> & { success: number }>()).results;
  return rows.map((r) => ({ ...r, success: !!r.success }));
}
