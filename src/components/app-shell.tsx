import { Suspense } from "react";
import { NavLink, Outlet, useLocation } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { BarChart3, Inbox, LogOut, Mail, MailPlus, Settings, ShieldAlert, ShieldCheck, Star } from "lucide-react";
import {
  Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupContent, SidebarGroupLabel, SidebarHeader, SidebarInset,
  SidebarMenu, SidebarMenuButton, SidebarMenuItem, SidebarProvider, SidebarRail, SidebarTrigger,
} from "@/components/ui/sidebar";
import { Separator } from "@/components/ui/separator";
import { Button } from "@/components/ui/button";
import { Breadcrumb, BreadcrumbItem, BreadcrumbList, BreadcrumbPage } from "@/components/ui/breadcrumb";
import { ThemeToggle } from "@/components/theme-toggle";
import { api, useInboxes, useSession } from "@/lib/api";
import { hueOf } from "@/lib/message";
import { cn } from "@/lib/utils";

export const BRAND = "MailLess";

const more = [
  { to: "/insights", label: "Insights", icon: BarChart3 },
  { to: "/settings", label: "Account settings", icon: Settings },
];

const titles: [RegExp, string][] = [
  [/^\/mail\/starred/, "Starred"], [/^\/mail\/spam/, "Spam"], [/^\/mail\/inbox\//, "Inbox"], [/^\/mail/, "All inboxes"],
  [/^\/inboxes\/.+/, "Inbox settings"], [/^\/insights/, "Insights"], [/^\/settings/, "Account settings"],
];

/** A count at the right edge of a sidebar row. Bold for unread, quiet for plain totals. */
function Count({ n, unread }: { n: number; unread?: boolean }) {
  if (!n) return null;
  return <span className={cn("ml-auto pl-2 text-xs tabular-nums group-data-[collapsible=icon]:hidden", unread ? "font-semibold text-foreground" : "text-muted-foreground")}>{n > 99 ? "99+" : n}</span>;
}

/** Eight well-separated hues, so two inboxes rarely look alike (a free hash over 360 degrees often lands two blues side by side). */
const INBOX_HUES = [25, 150, 250, 330, 85, 200, 290, 5];

/** The little colour dot that tells inboxes apart, the way labels do in a mail client. */
export function InboxDot({ id, paused, className }: { id: string; paused?: boolean; className?: string }) {
  return <span className={cn("size-2.5 shrink-0 rounded-full", className)} style={{ background: paused ? "var(--muted-foreground)" : `oklch(0.7 0.15 ${INBOX_HUES[hueOf(id) % INBOX_HUES.length]})`, opacity: paused ? 0.4 : 1 }} />;
}

function AppSidebar() {
  const { data: session } = useSession();
  const { data } = useInboxes();
  const qc = useQueryClient();
  const inboxes = data?.inboxes ?? [];
  const unread = inboxes.reduce((n, i) => n + i.stats.unread, 0);
  const spam = inboxes.reduce((n, i) => n + i.stats.spam, 0);
  const logout = async () => {
    await api("/logout", { method: "POST", body: {} }).catch(() => {});
    qc.clear();
    window.location.assign("/"); // full reload: guarantees no signed-in state survives
  };
  const folders = [
    { to: "/mail", label: "All inboxes", icon: Inbox, end: true, count: <Count n={unread} unread /> },
    { to: "/mail/starred", label: "Starred", icon: Star, count: null },
    { to: "/mail/spam", label: "Spam", icon: ShieldAlert, count: <Count n={spam} /> },
  ];
  return (
    <Sidebar collapsible="icon">
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton size="lg" asChild>
              <NavLink to="/mail">
                <div className="flex aspect-square size-8 items-center justify-center rounded-lg bg-primary text-primary-foreground"><Mail className="size-4" /></div>
                <div className="grid flex-1 text-left text-sm leading-tight">
                  <span className="truncate font-semibold">{BRAND}</span>
                  <span className="truncate text-xs text-muted-foreground">Forms and webhooks</span>
                </div>
              </NavLink>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
        <Button asChild className="mt-1 group-data-[collapsible=icon]:hidden"><NavLink to="/inboxes/new"><MailPlus /> New inbox</NavLink></Button>
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupContent>
            <SidebarMenu>
              {folders.map((f) => (
                <SidebarMenuItem key={f.to}>
                  <NavLink to={f.to} end={f.end}>
                    {({ isActive }) => (
                      <SidebarMenuButton isActive={isActive} tooltip={f.label} asChild>
                        <span><f.icon /><span className="flex-1 truncate">{f.label}</span>{f.count}</span>
                      </SidebarMenuButton>
                    )}
                  </NavLink>
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
        <SidebarGroup>
          <SidebarGroupLabel>Inboxes</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu>
              {inboxes.map((i) => (
                <SidebarMenuItem key={i.id}>
                  <NavLink to={`/mail/inbox/${i.id}`}>
                    {({ isActive }) => (
                      <SidebarMenuButton isActive={isActive} tooltip={i.name} asChild>
                        <span><InboxDot id={i.id} paused={i.status === "paused"} /><span className="flex-1 truncate">{i.name}</span><Count n={i.stats.unread} unread /></span>
                      </SidebarMenuButton>
                    )}
                  </NavLink>
                </SidebarMenuItem>
              ))}
              {inboxes.length === 0 && <p className="px-2 py-1.5 text-xs text-muted-foreground group-data-[collapsible=icon]:hidden">No inboxes yet.</p>}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
        <SidebarGroup>
          <SidebarGroupContent>
            <SidebarMenu>
              {more.map((n) => (
                <SidebarMenuItem key={n.to}>
                  <NavLink to={n.to}>
                    {({ isActive }) => (
                      <SidebarMenuButton isActive={isActive} tooltip={n.label} asChild>
                        <span><n.icon /><span>{n.label}</span></span>
                      </SidebarMenuButton>
                    )}
                  </NavLink>
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          <SidebarMenuItem>
            <div className="flex items-center gap-2 px-2 py-1.5 text-xs text-muted-foreground group-data-[collapsible=icon]:hidden">
              <ShieldCheck className="size-3.5" />
              <span className="truncate" title={session?.email}>{session?.mode === "access" ? (session.email ?? "Cloudflare Access") : session?.mode === "accounts" ? session.email : "Password session"}</span>
              <span className="ml-auto">v{session?.version}</span>
            </div>
          </SidebarMenuItem>
          {(session?.mode === "password" || session?.mode === "accounts") && (
            <SidebarMenuItem>
              <SidebarMenuButton onClick={logout} tooltip="Sign out"><LogOut /><span>Sign out</span></SidebarMenuButton>
            </SidebarMenuItem>
          )}
        </SidebarMenu>
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  );
}

export function AppShell() {
  const { pathname } = useLocation();
  const title = titles.find(([re]) => re.test(pathname))?.[1] ?? "";
  // The mail view fills the window like a mail client; every other page is a normal scrolling page.
  const mail = pathname.startsWith("/mail");
  return (
    <SidebarProvider>
      <AppSidebar />
      <SidebarInset className={cn(mail && "h-svh overflow-hidden")}>
        <header className="flex h-14 shrink-0 items-center gap-2 border-b px-4">
          <SidebarTrigger className="-ml-1" />
          <Separator orientation="vertical" className="mr-2 h-4" />
          <Breadcrumb><BreadcrumbList><BreadcrumbItem><BreadcrumbPage>{title}</BreadcrumbPage></BreadcrumbItem></BreadcrumbList></Breadcrumb>
          <div className="ml-auto flex items-center gap-1">
            <Button asChild size="sm"><NavLink to="/inboxes/new"><MailPlus /> New inbox</NavLink></Button>
            <ThemeToggle />
          </div>
        </header>
        {mail
          ? <main className="min-h-0 flex-1"><Suspense><Outlet /></Suspense></main>
          : <main className="mx-auto w-full max-w-6xl flex-1 space-y-6 p-4 md:p-6"><Suspense><Outlet /></Suspense></main>}
      </SidebarInset>
    </SidebarProvider>
  );
}
