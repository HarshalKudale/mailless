import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { Loader2 } from "lucide-react";
import { useInboxes, useSession } from "@/lib/api";
import { AppShell } from "@/components/app-shell";
import Login from "@/pages/login";
import Setup from "@/pages/setup";
import MailPage from "@/pages/mail";
import InboxWizard from "@/pages/inbox-wizard";
import InboxSettings from "@/pages/inbox-settings";
import Insights from "@/pages/insights";
import SettingsPage from "@/pages/settings";

function Splash() {
  return <div className="grid min-h-svh place-items-center"><Loader2 className="size-6 animate-spin text-muted-foreground" /></div>;
}

/** First run: go straight to creating an inbox. Nothing else is needed (Cloudflare and email copies are optional extras). */
function FirstRunGate({ children }: { children: React.ReactNode }) {
  const { data, isLoading, isFetching } = useInboxes();
  const { pathname } = useLocation();
  // An empty list that is still being refreshed may just be a cached copy from before the first inbox was made.
  if (isLoading || (isFetching && data?.inboxes.length === 0)) return <Splash />;
  if (data && data.inboxes.length === 0 && pathname === "/mail") return <Navigate to="/inboxes/new?first=1" replace />;
  return <>{children}</>;
}

export default function App() {
  const { data: session, isLoading, error } = useSession();
  if (isLoading) return <Splash />;
  if (error || !session) return <div className="grid min-h-svh place-items-center p-6 text-sm text-destructive">Could not reach the API: {(error as Error)?.message}</div>;
  if (session.mode === "setup") return <Setup />;
  if (!session.authenticated) {
    if (session.mode === "access") return <div className="grid min-h-svh place-items-center p-6 text-center text-sm text-muted-foreground">Cloudflare Access did not authenticate this request.<br />Open this page through your Access login, then reload.</div>;
    return <Routes><Route path="/login" element={<Login />} /><Route path="*" element={<Navigate to="/login" replace />} /></Routes>;
  }
  return (
    <Routes>
      <Route path="/login" element={<Navigate to="/" replace />} />
      {/* Full-screen onboarding pages: no mail chrome. */}
      {/* Old links: Cloudflare setup now lives in Account settings. */}
      <Route path="/connect" element={<Navigate to="/settings?tab=cloudflare" replace />} />
      <Route path="/forwarding" element={<Navigate to="/settings?tab=cloudflare" replace />} />
      <Route path="/inboxes/new" element={<InboxWizard />} />
      <Route element={<AppShell />}>
        <Route path="/" element={<Navigate to="/mail" replace />} />
        <Route path="/mail" element={<FirstRunGate><MailPage /></FirstRunGate>} />
        <Route path="/mail/starred" element={<MailPage />} />
        <Route path="/mail/spam" element={<MailPage />} />
        <Route path="/mail/inbox/:inboxId" element={<MailPage />} />
        <Route path="/inboxes/:id" element={<InboxSettings />} />
        <Route path="/insights" element={<Insights />} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}
