import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider } from "next-themes";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Toaster } from "@/components/ui/sonner";
import { UiExtensionContext, type UiExtension } from "@/lib/extension";
import App from "./App";
import { registerWorker } from "@/lib/push";
import "@/lib/install"; // listens for the browser's install offer from the start
import "./index.css";

export function mount(extension?: UiExtension) {
  // Shows notifications, and lets the dashboard be installed as an app.
  void registerWorker()?.catch(() => {});
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false, staleTime: 10_000 } },
  });

  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <ThemeProvider attribute="class" defaultTheme="system" enableSystem storageKey="cmfr-theme" disableTransitionOnChange>
        <QueryClientProvider client={queryClient}>
          <TooltipProvider delayDuration={150}>
            <UiExtensionContext.Provider value={extension}>
              <BrowserRouter>
                <App />
              </BrowserRouter>
            </UiExtensionContext.Provider>
            <Toaster richColors closeButton />
          </TooltipProvider>
        </QueryClientProvider>
      </ThemeProvider>
    </StrictMode>,
  );
}
