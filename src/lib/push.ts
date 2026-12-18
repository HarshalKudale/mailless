// Notifications in this browser (Web Push). The Worker sends them (worker/push.ts); public/sw.js shows them. This browser
// keeps its own choices and sends them all whenever it registers, so a new device starts with everything on.

import { api } from "@/lib/api";

export interface PushChoices { new_messages: boolean; relay_failures: boolean; previews: boolean; muted: string[] }

const CHOICES_KEY = "postsink.notifications";
export const DEFAULT_CHOICES: PushChoices = { new_messages: true, relay_failures: true, previews: true, muted: [] };

export function savedChoices(): PushChoices {
  try {
    return { ...DEFAULT_CHOICES, ...(JSON.parse(localStorage.getItem(CHOICES_KEY) ?? "{}") as Partial<PushChoices>) };
  } catch {
    return DEFAULT_CHOICES;
  }
}
const saveChoices = (c: PushChoices) => { try { localStorage.setItem(CHOICES_KEY, JSON.stringify(c)); } catch { /* not kept: only defaults next time */ } };

/** An iPhone or iPad, whatever the browser (they all run Safari's engine). iPadOS says it is a Mac, but has a touch screen. */
export const isIos = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.userAgent.includes("Macintosh") && navigator.maxTouchPoints > 1);

// The installed app starts at /?source=app (public/site.webmanifest's start_url). That is noted for the life of this window,
// and taken off the address, so that the app is known as the app even where the browser doesn't say so: Firefox on Android
// before 116 answers "browser" to `display-mode` inside an installed app. Read once, before the router moves to /mail.
const APP_KEY = "postsink.app";
if (typeof window !== "undefined") {
  try {
    const url = new URL(window.location.href);
    if (url.searchParams.get("source") === "app") {
      sessionStorage.setItem(APP_KEY, "1");
      url.searchParams.delete("source");
      window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
    }
  } catch { /* storage unavailable: display-mode still tells most browsers */ }
}

/** The display modes of an installed app. A browser tab is "browser". */
export const APP_DISPLAY_MODES = ["standalone", "fullscreen", "minimal-ui", "window-controls-overlay"] as const;

const startedAsApp = () => { try { return sessionStorage.getItem(APP_KEY) === "1"; } catch { return false; } };

/** Opened from the Home Screen, the Dock or as an installed app, rather than in a browser tab. */
export const isStandalone = () =>
  APP_DISPLAY_MODES.some((mode) => window.matchMedia(`(display-mode: ${mode})`).matches) ||
  (navigator as { standalone?: boolean }).standalone === true || // Safari on iOS
  document.referrer.startsWith("android-app://") || // a Trusted Web Activity
  startedAsApp();

/**
 * `ready`: notifications can be turned on here. `install`: an iPhone or iPad, which only allows them once PostSink is on the Home
 * Screen. `insecure`: not over https (or localhost). `unsupported`: this browser has no Web Push.
 */
export type PushSupport = "ready" | "install" | "insecure" | "unsupported";

export function pushSupport(): PushSupport {
  if (!window.isSecureContext) return "insecure";
  const has = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  if (isIos() && !isStandalone()) return "install";
  return has ? "ready" : "unsupported";
}

/** The service worker, registered once per page load. It also makes the page installable as an app. */
let worker: Promise<ServiceWorkerRegistration> | null = null;
export function registerWorker(): Promise<ServiceWorkerRegistration> | null {
  if (!("serviceWorker" in navigator) || !window.isSecureContext) return null;
  worker ??= navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready);
  worker.catch(() => { worker = null; });
  return worker;
}

export async function currentSubscription(): Promise<PushSubscription | null> {
  if (pushSupport() !== "ready") return null;
  const reg = await registerWorker();
  return (await reg?.pushManager.getSubscription()) ?? null;
}

const b64urlBytes = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), (c) => c.charCodeAt(0));

const sameKey = (a: ArrayBuffer | null, b: Uint8Array) => !!a && a.byteLength === b.length && new Uint8Array(a).every((x, i) => x === b[i]);

/**
 * The deployment's key, asked for once. Settings asks before the switch is tapped: Safari wants `subscribe` to follow the tap
 * with nothing in between that waits on the network.
 */
let serverKey: Promise<string> | null = null;
export function prefetchKey(): Promise<string> {
  serverKey ??= api<{ key: string }>("/push").then((r) => r.key);
  serverKey.catch(() => { serverKey = null; });
  return serverKey;
}

/** A subscription made with this deployment's key: the one there is, or a new one (the key changed, or there was none). */
async function subscribe(reg: ServiceWorkerRegistration): Promise<PushSubscription> {
  const wanted = b64urlBytes(await prefetchKey());
  const existing = await reg.pushManager.getSubscription();
  if (existing && sameKey(existing.options.applicationServerKey, wanted)) return existing;
  await existing?.unsubscribe();
  return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: wanted });
}

async function register(sub: PushSubscription, choices: PushChoices) {
  const { endpoint, keys } = sub.toJSON() as { endpoint: string; keys: { p256dh: string; auth: string } };
  await api("/push", { method: "PUT", body: { endpoint, keys, ...choices } });
}

/** Asks for permission (call it from a tap) and turns notifications on in this browser. False if permission was refused. */
export async function turnOn(): Promise<boolean> {
  void prefetchKey().catch(() => {}); // already on its way from the settings page, normally
  if ((await Notification.requestPermission()) !== "granted") return false;
  const reg = await registerWorker();
  if (!reg) return false;
  await register(await subscribe(reg), savedChoices());
  return true;
}

/** Stops them here, and tells the Worker to forget this browser. */
export async function turnOff(): Promise<void> {
  const sub = await currentSubscription().catch(() => null);
  if (!sub) return;
  await api("/push/forget", { method: "POST", body: { endpoint: sub.endpoint } }).catch(() => {});
  await sub.unsubscribe().catch(() => {});
}

/** Saves new choices here, and sends them if notifications are on. */
export async function updateChoices(choices: PushChoices): Promise<void> {
  saveChoices(choices);
  const sub = await currentSubscription();
  if (sub && Notification.permission === "granted") await register(sub, choices);
}

/**
 * Each time the dashboard opens signed in: registers again, so the Worker knows this browser is still in use, follows a new
 * subscription if the browser changed it, and takes it along to whoever is signed in now.
 */
export async function refreshSubscription(): Promise<void> {
  if (pushSupport() !== "ready" || Notification.permission !== "granted") return;
  const reg = await registerWorker();
  if (!reg || !(await reg.pushManager.getSubscription())) return;
  await register(await subscribe(reg), savedChoices());
}

export async function sendTest(): Promise<void> {
  const sub = await currentSubscription();
  if (!sub) throw new Error("Notifications aren't on in this browser.");
  await api("/push/test", { method: "POST", body: { endpoint: sub.endpoint } });
}
