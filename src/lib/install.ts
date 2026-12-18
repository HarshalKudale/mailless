// Installing PostSink as an app (a PWA): on the Home Screen of a phone, or in the Dock or Start menu of a computer. Nothing
// here is forced: the dashboard offers it once, with "Don't show again", and Account settings always has it.

import { useEffect, useState } from "react";
import { isIos, isStandalone } from "@/lib/push";

interface InstallEvent extends Event { prompt(): Promise<void>; userChoice: Promise<{ outcome: "accepted" | "dismissed" }> }

// Chrome, Edge and Samsung Internet say once, early, that the page can be installed. Listened for from the first script.
let offer: InstallEvent | null = null;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((l) => l());
if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); offer = e as InstallEvent; changed(); });
  window.addEventListener("appinstalled", () => { offer = null; changed(); });
}

/** A phone or tablet, rather than a computer. */
export const isPhone = () => isIos() || /Android|Mobi/i.test(navigator.userAgent);
const isMacSafari = () => !isIos() && /Macintosh/.test(navigator.userAgent) && /Safari\//.test(navigator.userAgent) && !/Chrome|Chromium|Edg|Firefox|OPR/.test(navigator.userAgent);

/**
 * How PostSink can be installed here. `prompt`: the browser's own install dialog. The others are steps to follow by hand.
 * `installed`: already open as the app. `none`: this browser can't install it (Firefox on a computer).
 */
export type InstallWay = "installed" | "prompt" | "ios" | "mac-safari" | "phone-menu" | "none";

export function installWay(): InstallWay {
  if (isStandalone()) return "installed";
  if (offer) return "prompt";
  if (isIos()) return "ios";
  if (isMacSafari()) return "mac-safari";
  if (isPhone()) return "phone-menu";
  return "none";
}

/** What `installWay` says now, kept up to date as the browser's offer arrives or is used. */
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

/** Shows the browser's install dialog. True if it was installed. */
export async function promptInstall(): Promise<boolean> {
  if (!offer) return false;
  const e = offer;
  await e.prompt();
  const { outcome } = await e.userChoice;
  offer = null; // it can be shown only once
  changed();
  return outcome === "accepted";
}

/** In words, for the ways that are steps to follow. */
export const INSTALL_STEPS: Partial<Record<InstallWay, string>> = {
  ios: "Tap the Share button, then “Add to Home Screen”.",
  "mac-safari": "In Safari’s menu bar, choose File, then “Add to Dock”.",
  "phone-menu": "Open your browser’s menu, then choose “Install app” or “Add to Home screen”.",
};

const NEVER_KEY = "postsink.install-offer";
const LATER_KEY = "postsink.install-offer-later";

/** Whether the dashboard should offer it: not if it is the app already, can't be installed, or the offer was put away. */
export function shouldOffer(way: InstallWay): boolean {
  if (way === "installed" || way === "none") return false;
  // On a computer only when the browser has an install dialog or Safari can add it to the Dock: no menu hunting.
  if (!isPhone() && way !== "prompt" && way !== "mac-safari") return false;
  try {
    return localStorage.getItem(NEVER_KEY) !== "never" && sessionStorage.getItem(LATER_KEY) !== "1";
  } catch {
    return true;
  }
}

export function putAwayOffer(forGood: boolean) {
  try {
    if (forGood) localStorage.setItem(NEVER_KEY, "never");
    else sessionStorage.setItem(LATER_KEY, "1");
  } catch { /* storage unavailable: it just shows again */ }
}
