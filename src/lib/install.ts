// Installing PostSink as an app (a PWA): on the Home Screen of a phone, or in the Dock or Start menu of a computer. The
// dashboard has no install button of its own: the manifest lets each browser offer it in its own way. The Notifications page
// says where that is, until PostSink is open as the app.

import { useEffect, useState } from "react";
import { APP_DISPLAY_MODES, isIos, isStandalone } from "@/lib/push";

// Chrome, Edge and Samsung Internet say once, early, that the page can be installed. Only noted, never held back, so the
// browser still shows its own install offer.
let installable = false;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((l) => l());
if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", () => { installable = true; changed(); });
  window.addEventListener("appinstalled", () => { installable = false; changed(); });
  // A computer's browser can move this window into the app ("Open in app") and back.
  for (const mode of APP_DISPLAY_MODES) window.matchMedia(`(display-mode: ${mode})`).addEventListener?.("change", changed);
}

/** A phone or tablet, rather than a computer. */
export const isPhone = () => isIos() || /Android|Mobi/i.test(navigator.userAgent);
const isMacSafari = () => !isIos() && /Macintosh/.test(navigator.userAgent) && /Safari\//.test(navigator.userAgent) && !/Chrome|Chromium|Edg|Firefox|OPR/.test(navigator.userAgent);
/** Firefox on Android, which installs from its menu only. */
const isAndroidFirefox = () => /Android/i.test(navigator.userAgent) && /Firefox\//.test(navigator.userAgent);

/**
 * How PostSink can be installed here. `browser`: the browser has its own install offer. The others are steps to follow.
 * `installed`: already open as the app. `none`: this browser can't install it (Firefox on a computer).
 */
export type InstallWay = "installed" | "browser" | "ios" | "mac-safari" | "firefox" | "phone-menu" | "none";

export function installWay(): InstallWay {
  if (isStandalone()) return "installed";
  if (isIos()) return "ios";
  if (isMacSafari()) return "mac-safari";
  if (isAndroidFirefox()) return "firefox";
  if (installable) return "browser";
  if (isPhone()) return "phone-menu";
  return "none";
}

/** What `installWay` says now, kept up to date as the browser says it can install, or it is installed. */
export function useInstallWay(): InstallWay {
  const [way, setWay] = useState(installWay);
  useEffect(() => {
    const update = () => setWay(installWay());
    listeners.add(update);
    update();
    return () => void listeners.delete(update);
  }, []);
  return way;
}

/** Where to find the browser's own way to install, in words. */
export const INSTALL_STEPS: Partial<Record<InstallWay, string>> = {
  browser: isPhone()
    ? "Open your browser’s menu and choose “Install app” or “Add to Home screen”."
    : "Use the install button at the end of the address bar, or choose “Install PostSink” in the browser’s menu.",
  ios: "Tap the Share button, then “Add to Home Screen”. On iPhone and iPad, notifications only work in the installed app.",
  "mac-safari": "In Safari’s menu bar, choose File, then “Add to Dock”.",
  firefox: "Firefox installs it from its menu: tap ⋮, then “Add app to Home screen”.",
  "phone-menu": "Open your browser’s menu, then choose “Install app” or “Add to Home screen”.",
};
