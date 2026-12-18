import { useState } from "react";
import { useLocation } from "react-router-dom";
import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { INSTALL_STEPS, isPhone, promptInstall, putAwayOffer, shouldOffer, useInstallWay } from "@/lib/install";

/** Offers to install PostSink as an app, once a visit, until "Don't show again". Account settings keeps the same offer. */
export function InstallOffer() {
  const way = useInstallWay();
  const [away, setAway] = useState(false);
  const { pathname, search } = useLocation();
  // The settings page with the same offer on it doesn't need this one over it.
  if (away || !shouldOffer(way) || (pathname === "/settings" && new URLSearchParams(search).get("tab") === "device")) return null;
  const close = (forGood: boolean) => { putAwayOffer(forGood); setAway(true); };
  const where = isPhone() ? "your Home Screen" : "your Dock or Start menu";
  return (
    <div role="dialog" aria-labelledby="install-offer-title" className="rise fixed inset-x-3 bottom-3 z-40 rounded-2xl border bg-card p-4 text-sm shadow-lg md:inset-x-auto md:right-6 md:bottom-6 md:w-[380px]">
      <div className="flex items-start gap-3">
        <img src="/icon-192.png" alt="" className="size-11 shrink-0 rounded-[10px]" />
        <div className="min-w-0 flex-1">
          <h2 id="install-offer-title" className="font-semibold">Install PostSink</h2>
          <p className="text-muted-foreground">Open it from {where} like any app, and get notifications for new messages.</p>
          {way !== "prompt" && <p className="mt-1.5">{INSTALL_STEPS[way]}</p>}
        </div>
        <Button variant="ghost" className="-mt-1.5 -mr-1.5 size-11 shrink-0 rounded-[10px] text-muted-foreground" onClick={() => close(false)} aria-label="Not now" title="Not now"><X /></Button>
      </div>
      <div className="mt-3 flex items-center justify-end gap-2">
        <Button variant="ghost" className="h-11 rounded-[10px] px-3.5 text-muted-foreground" onClick={() => close(true)}>Don't show again</Button>
        {way === "prompt" && <Button className="h-11 rounded-[10px] px-[18px] font-semibold" onClick={async () => { if (await promptInstall()) setAway(true); }}>Install</Button>}
      </div>
    </div>
  );
}
