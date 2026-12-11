import { useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";

export function useSignOut() {
  const qc = useQueryClient();
  return async () => {
    await api("/logout", { method: "POST", body: {} }).catch(() => {});
    qc.clear();
    window.location.assign("/"); // full reload: guarantees no signed-in state survives
  };
}
