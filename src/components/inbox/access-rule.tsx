import { useRef, useState } from "react";
import { Loader2, Lock } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { TagInput } from "@/components/tag-input";
import { Drawer, drawerActions } from "@/components/inbox/drawer";
import { settingsButton, settingsField } from "@/components/settings-panel";
import { api, MAIL_KEYS, useApiMutation } from "@/lib/api";
import type { Inbox } from "@shared/types";

const ORIGIN = /^https?:\/\/(\*\.)?[A-Za-z0-9.-]+(:\d+)?$/;

/**
 * Who a website form accepts posts from, shown as the first rule. It is kept in the inbox's own settings, not with the
 * other rules: the browser's pre-flight needs the list, and Turnstile is a question put to Cloudflare. So it always
 * runs before them, and can't be moved, switched off or deleted.
 */
export function AccessRule({ inbox, Mono }: { inbox: Inbox; Mono: (p: { children: React.ReactNode }) => React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3.5 pr-4 pl-3 max-sm:gap-y-3 max-sm:pl-4">
      <div className="flex min-w-0 flex-[1_1_20rem] items-center gap-3">
        {/* As wide as the arrows that move other rules, so the names line up. */}
        <span className="grid w-6 shrink-0 place-items-center text-muted-foreground max-sm:hidden"><Lock className="size-3.5" aria-hidden /></span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold">Who can post</span>
            <span className="rounded-full border px-2.5 py-0.5 text-xs font-medium text-destructive">Refuse (403)</span>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-muted-foreground">
            <span>When</span>
            <Mono>header.origin</Mono>
            <span>{inbox.allowed_origins.length > 1 ? "is not one of" : "is not"}</span>
            {inbox.allowed_origins.map((o) => <span key={o} className="contents"><Mono>{o}</Mono></span>)}
            {inbox.turnstile_enabled && <span className="basis-full">Or when the Turnstile check fails</span>}
          </div>
        </div>
      </div>
      <div className="ml-auto flex items-center gap-4 max-sm:w-full max-sm:justify-between">
        <span className="text-[13px] text-muted-foreground">Always on, runs first</span>
        <Button variant="outline" className={settingsButton} aria-label="Edit who can post" onClick={() => setOpen(true)}>Edit</Button>
      </div>
      {open && <AccessDrawer inbox={inbox} onClose={() => setOpen(false)} />}
    </div>
  );
}

function AccessDrawer({ inbox, onClose }: { inbox: Inbox; onClose: () => void }) {
  const [origins, setOrigins] = useState(inbox.allowed_origins);
  const [key, setKey] = useState(inbox.turnstile_secret);
  /** Typed into the websites box and not taken as an address. */
  const unadded = useRef("");
  const patch = useApiMutation((body: unknown) => api(`/inboxes/${inbox.id}`, { method: "PATCH", body }), [["inbox", inbox.id], ...MAIL_KEYS]);

  const save = async () => {
    if (unadded.current.trim()) { toast.error(`“${unadded.current.trim()}” isn’t a website address yet. Fix it or clear it.`); return; }
    try {
      // The saved key only ever comes back masked, so it is sent only when it was changed.
      await patch.mutateAsync({ allowed_origins: origins, ...(key === inbox.turnstile_secret ? {} : { turnstile_secret: key }) });
      toast.success("Rule saved");
      onClose();
    } catch (e) { toast.error((e as Error).message); }
  };

  return (
    <Drawer open onClose={onClose} title="Who can post"
      footer={<>
        <div className="max-sm:hidden" />
        <div className={drawerActions}>
          <Button variant="outline" className={settingsButton} onClick={onClose}>Cancel</Button>
          <Button className={settingsButton} disabled={!origins.length || patch.isPending} onClick={() => void save()}>{patch.isPending && <Loader2 className="animate-spin" />}Save rule</Button>
        </div>
      </>}>
      <p className="text-muted-foreground">Anything else is turned away before the other rules run, and isn’t saved.</p>
      <div className="flex flex-col gap-1.5">
        <label htmlFor="origins" className="font-medium">Allowed websites</label>
        <TagInput id="origins" value={origins} onChange={setOrigins} onDraft={(text) => { unadded.current = text; }} max={25} placeholder="https://example.com" inputClassName={settingsField}
          validate={(v) => (ORIGIN.test(v) ? null : "Use scheme + host, e.g. https://example.com or https://*.example.com")} />
        <span className="text-[13px] text-muted-foreground">Press Enter to add. <code>https://*.example.com</code> covers subdomains.</span>
      </div>
      <label className="flex flex-col gap-1.5 font-medium">Cloudflare Turnstile key
        <Input className={settingsField} type="password" autoComplete="off" placeholder="Optional" value={key} onFocus={(e) => e.target.select()} onChange={(e) => setKey(e.target.value)} />
        <span className="text-[13px] font-normal text-muted-foreground">Adds an “are you human” check. Leave empty for none.</span>
      </label>
    </Drawer>
  );
}
