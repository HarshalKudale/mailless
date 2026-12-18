import { useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { turnOff } from "@/lib/push";

export function useSignOut() {
  const qc = useQueryClient();
  return async () => {
    // A shared computer shouldn't keep hearing about this account.
    await turnOff().catch(() => {});
    await api("/logout", { method: "POST", body: {} }).catch(() => {});
    qc.clear();
    window.location.assign("/"); // full reload: guarantees no signed-in state survives
  };
}
