import { useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { ApiError, api } from "@/lib/api";

const MIN = 12;

export function ChangePasswordCard() {
  const [current, setCurrent] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<{ field?: string; message: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (password.length < MIN) return setError({ field: "password", message: `Use at least ${MIN} characters.` });
    if (password !== confirm) return setError({ field: "confirm", message: "The passwords don't match." });
    setBusy(true); setError(null);
    try {
      await api("/password", { method: "POST", body: { current, password } });
      toast.success("Password changed. Other devices have been signed out.");
      setCurrent(""); setPassword(""); setConfirm("");
    } catch (err) {
      setError({ field: err instanceof ApiError ? err.field : undefined, message: (err as Error).message });
    } finally { setBusy(false); }
  };
  const bad = (f: string) => error?.field === f;

  return (
    <Card>
      <CardHeader><CardTitle className="text-base">Change password</CardTitle><CardDescription>Changing it signs you out everywhere else.</CardDescription></CardHeader>
      <CardContent>
        <form onSubmit={submit} className="max-w-sm">
          <FieldGroup>
            <Field data-invalid={bad("current")}>
              <FieldLabel htmlFor="current-password">Current password</FieldLabel>
              <Input id="current-password" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} aria-invalid={bad("current")} />
              {bad("current") ? <FieldError>{error!.message}</FieldError> : <FieldDescription>Forgot it? Your <code>ADMIN_PASSWORD</code> secret works here too.</FieldDescription>}
            </Field>
            <Field data-invalid={bad("password")}>
              <FieldLabel htmlFor="new-password">New password</FieldLabel>
              <Input id="new-password" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} aria-invalid={bad("password")} />
              {bad("password") ? <FieldError>{error!.message}</FieldError> : <FieldDescription>At least {MIN} characters.</FieldDescription>}
            </Field>
            <Field data-invalid={bad("confirm")}>
              <FieldLabel htmlFor="confirm-password">Confirm new password</FieldLabel>
              <Input id="confirm-password" type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} aria-invalid={bad("confirm")} />
              {bad("confirm") ? <FieldError>{error!.message}</FieldError> : null}
            </Field>
            {error && !error.field ? <FieldError>{error.message}</FieldError> : null}
            <div><Button type="submit" variant="outline" disabled={busy || !current || !password || !confirm}>{busy && <Loader2 className="animate-spin" />} Change password</Button></div>
          </FieldGroup>
        </form>
      </CardContent>
    </Card>
  );
}
