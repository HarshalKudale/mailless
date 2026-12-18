import { Suspense, useEffect } from "react";
import { Outlet, useLocation } from "react-router-dom";
import { Loader2, Menu } from "lucide-react";
import { SidebarInset, SidebarProvider, useSidebar } from "@/components/ui/sidebar";
import { Button } from "@/components/ui/button";
import { AppSidebar, BRAND } from "@/components/app-sidebar";
import { InstallOffer } from "@/components/install-offer";
import { ThemeToggle } from "@/components/theme-toggle";
import { refreshSubscription } from "@/lib/push";
import { useInboxes, useInstance } from "@/lib/api";
import { readPath } from "@/lib/scope";
import { cn } from "@/lib/utils";

/** What the sidebar was last left as; a window too narrow for a sidebar and two columns starts with the rail. */
function sidebarOpen(): boolean {
  const left = document.cookie.match(/(?:^|; )sidebar_state=(true|false)/)?.[1];
  return left ? left === "true" : window.innerWidth >= 1100;
}

/** On a phone: the button that brings the sidebar in, and which inbox you are in. */
function PhoneBar() {
  const { setOpenMobile, openMobile } = useSidebar();
  const { pathname } = useLocation();
  const { data } = useInboxes();
  const here = readPath(pathname);
  const title = here.view || here.inbox ? (data?.inboxes.find((i) => i.id === here.inbox)?.name ?? "All inboxes") : BRAND;
  return (
    <header className="sticky top-0 z-20 flex h-14 shrink-0 items-center gap-2 border-b bg-sidebar px-2 md:hidden">
      <Button variant="ghost" className="size-11" onClick={() => setOpenMobile(true)} aria-label="Open menu" aria-expanded={openMobile}><Menu className="size-5" /></Button>
      <span className="min-w-0 flex-1 truncate font-semibold">{title}</span>
      <ThemeToggle className="size-11" />
    </header>
  );
}

export function AppShell() {
  const { pathname } = useLocation();
  const readOnly = useInstance().data?.instance.read_only;
  // Signed in: keep this browser's notifications registered to whoever that is (lib/push.ts).
  useEffect(() => { void refreshSubscription().catch(() => {}); }, []);
  // The mail view fills the window like a mail client; every other page is a normal scrolling page.
  const mail = pathname.startsWith("/mail");
  // Account settings has a column of its own beside the page, so it lays itself out edge to edge.
  const bare = pathname.startsWith("/settings");
  // A boundary for each part of the dashboard (the mail views are one), so that a part still downloading shows as
  // loading straight away instead of leaving the last page up.
  const page = (
    <Suspense key={pathname.split("/")[1]} fallback={<div className="grid min-h-60 place-items-center"><Loader2 className="size-6 animate-spin text-muted-foreground" /></div>}>
      <Outlet />
    </Suspense>
  );
  return (
    <SidebarProvider defaultOpen={sidebarOpen()} style={{ "--sidebar-width": "15.5rem", "--sidebar-width-icon": "4.3125rem" } as React.CSSProperties}>
      <AppSidebar />
      <SidebarInset className={cn("min-w-0", mail && "h-svh overflow-hidden")}>
        <PhoneBar />
        {readOnly && <p role="status" className="shrink-0 border-b bg-tint px-4 py-2.5 text-sm text-pretty md:px-7"><strong className="font-semibold">Read only.</strong> {readOnly}</p>}
        {mail
          ? <div className="min-h-0 flex-1">{page}</div>
          : bare ? <div className="flex min-w-0 flex-1 flex-col">{page}</div>
          : <div className="mx-auto w-full max-w-[1500px] flex-1 space-y-5 p-4 md:p-7">{page}</div>}
      </SidebarInset>
      <InstallOffer />
    </SidebarProvider>
  );
}
