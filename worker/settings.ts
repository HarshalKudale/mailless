import type { Env } from "./env";
import type { WorkersPlanSetting } from "../shared/types";

/** Instance-level key/value settings stored in D1 (`settings` table). */
export async function getSetting(env: Env, key: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

export async function setSetting(env: Env, key: string, value: string): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  )
    .bind(key, value, Date.now())
    .run();
}

const RETENTION_KEY = "default_retention_days";
export const DEFAULT_RETENTION = 90;

/** Days to keep message records (0 = forever): dashboard setting, else the optional env var, else 90. */
export async function getDefaultRetention(env: Env): Promise<number> {
  const stored = await getSetting(env, RETENTION_KEY);
  const raw = stored ?? env.DEFAULT_RETENTION_DAYS;
  if (raw === null || raw === undefined || String(raw).trim() === "") return DEFAULT_RETENTION;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_RETENTION;
}

export async function setDefaultRetention(env: Env, days: number): Promise<void> {
  await setSetting(env, RETENTION_KEY, String(days));
}

const PLAN_KEY = "workers_plan";

/** `auto` (the default) follows what Cloudflare reports for the connected token; `free` / `paid` override it. */
export async function getWorkersPlanSetting(env: Env): Promise<WorkersPlanSetting> {
  const v = await getSetting(env, PLAN_KEY);
  return v === "free" || v === "paid" ? v : "auto";
}

export async function setWorkersPlanSetting(env: Env, plan: WorkersPlanSetting): Promise<void> {
  await setSetting(env, PLAN_KEY, plan);
}
