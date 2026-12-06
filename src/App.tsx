import React, { useEffect } from "react";
import AppShell from "./components/AppShell";
import ErrorBoundary from "./components/ErrorBoundary";
import { useLiveStream } from "./hooks/useLiveStream";
import { useVenueSchemas } from "./hooks/useVenueSchemas";
import { useAppStore, type PageKey } from "./store/useAppStore";
import AccountPage from "./pages/AccountPage";
import TradingPage from "./pages/TradingPage";
import SystemPage from "./pages/SystemPage";

const PAGE_TITLES: Record<PageKey, string> = {
  account: "账户",
  trading: "交易",
  system: "系统",
};

const PAGE_KEYS: PageKey[] = ["account", "trading", "system"];

export default function App() {
  const page = useAppStore((s) => s.page);
  const setPage = useAppStore((s) => s.setPage);

  useLiveStream();
  useVenueSchemas();

  useEffect(() => {
    const fromHash = () => {
      const h = window.location.hash.replace(/^#\/?/, "");
      if ((PAGE_KEYS as string[]).includes(h)) setPage(h as PageKey);
    };
    fromHash();
    window.addEventListener("hashchange", fromHash);
    return () => window.removeEventListener("hashchange", fromHash);
  }, [setPage]);

  useEffect(() => {
    window.history.replaceState(null, "", `#/${page}`);
  }, [page]);

  return (
    <ErrorBoundary>
      <AppShell title={PAGE_TITLES[page]}>
        {page === "account" && <AccountPage />}
        {page === "trading" && <TradingPage />}
        {page === "system" && <SystemPage />}
      </AppShell>
    </ErrorBoundary>
  );
}
