import type { Env } from "./env";
import type { InstanceInfo } from "../shared/types";
import { detectWorkersPlan } from "./cf-api";
import { getWorkersPlanSetting } from "./settings";

/**
 * Which Workers plan forwarding should assume. On Workers Paid, Cloudflare Email Service sends to any address, so
 * forwarding recipients need no verification. On Free it only sends to verified destination addresses.
 *
 * The dashboard setting decides. `auto` (the default) uses what Cloudflare reports for the connected token and
 * assumes Free when it can't tell: wrongly assuming Free only costs a verification step, wrongly assuming Paid would
 * let an address be saved that Cloudflare then refuses.
 */
export async function forwardingPlan(env: Env, ask = true): Promise<InstanceInfo["forwarding"]> {
  const plan_setting = await getWorkersPlanSetting(env);
  const plan_detected = ask ? await detectWorkersPlan(env) : null;
  const plan = plan_setting === "auto" ? (plan_detected ?? "free") : plan_setting;
  return { plan_setting, plan, plan_detected };
}
