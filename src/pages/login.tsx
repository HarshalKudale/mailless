import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2, Lock, Mail } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { ThemeToggle } from "@/components/theme-toggle";
import { api } from "@/lib/api";

function Shell({ description, children }: { description: string; children: React.ReactNode }) {
  return (
    <div className="relative grid min-h-svh place-items-center p-4">
      <div className="absolute right-4 top-4"><ThemeToggle /></div>
      <Card className="w-full max-w-sm">
        <CardHeader>
          <div className="mb-2 flex size-10 items-center justify-center rounded-lg bg-primary text-primary-foreground"><Mail className="size-5" /></div>
          <CardTitle>MailLess</CardTitle>
          <CardDescription>{description}</CardDescription>
        </CardHeader>
        {children}
      </Card>
    </div>
  );
}

/** The way back in: only someone with the Cloudflare account can do this. */
function Forgot({ back }: { back: () => void }) {
  return (
    <Shell description="Reset it from your Cloudflare account.">
      <CardContent className="text-sm text-muted-foreground">
        <ol className="list-decimal space-y-1 pl-4">
          <li>Open your Worker, then <b>Settings → Variables and Secrets</b>.</li>
          <li>Add or replace a <b>Secret</b> named <code>ADMIN_PASSWORD</code>, at least 12 characters, and deploy.</li>
          <li>Sign in with it. You can then save a new password under <b>Account settings → Dashboard access</b>.</li>
        </ol>
      </CardContent>
      <CardFooter className="mt-4 flex-col">
        <Button type="button" variant="link" size="sm" onClick={back}>Back to sign in</Button>
      </CardFooter>
    </Shell>
  );
}

export default function Login() {
  const [forgot, setForgot] = useState(false);
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();
  const qc = useQueryClient();

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      await api("/login", { method: "POST", body: { password } });
      await qc.invalidateQueries({ queryKey: ["session"] });
      navigate("/", { replace: true });
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  };

  if (forgot) return <Forgot back={() => setForgot(false)} />;
  return (
    <Shell description="Enter your password.">
      <form onSubmit={submit}>
        <CardContent>
          <FieldGroup>
            <Field data-invalid={!!error}>
              <FieldLabel htmlFor="password">Password</FieldLabel>
              <Input id="password" type="password" autoFocus autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} aria-invalid={!!error} />
              {error ? <FieldError>{error}</FieldError> : null}
            </Field>
          </FieldGroup>
        </CardContent>
        <CardFooter className="mt-4 flex-col gap-2">
          <Button type="submit" className="w-full" disabled={busy || !password}>{busy ? <Loader2 className="animate-spin" /> : <Lock />} Sign in</Button>
          <Button type="button" variant="link" size="sm" onClick={() => setForgot(true)}>Forgot password?</Button>
        </CardFooter>
      </form>
    </Shell>
  );
}

