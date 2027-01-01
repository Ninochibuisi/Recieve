import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import type { DemoLocal } from "./demo-api";
import { httpApi, takeCheckoutToken } from "./http-api";
import { startLang } from "./i18n";
// Fonts are bundled at build time, never fetched from a third party at runtime.
import "@fontsource-variable/geist/wght.css";
import "@fontsource-variable/geist-mono/wght.css";
import "./styles.css";

const isDemoLocal = (v: string | null): v is DemoLocal => v === "well" || v === "no" || v === "help" || v === "nobody";
const params = new URLSearchParams(location.search);
const sessionId = params.get("session") ?? "";
const embedded = window.parent !== window;
const token = takeCheckoutToken();

// A checkout link carries its token: talk to the real API. Without one, run the demo.
async function demo() {
  const [{ demoApi }, { installDemoWallet }] = await Promise.all([import("./demo-api"), import("./wallet/demo-wallet")]);
  installDemoWallet();
  return demoApi(/^[A-Za-z0-9_-]{8,64}$/.test(sessionId) ? sessionId : "sess_demo000001", { testMode: params.get("mode") === "test", ...(isDemoLocal(params.get("local")) ? { local: params.get("local") as DemoLocal } : {}) });
}

const [api] = await Promise.all([token ? httpApi(token) : demo(), startLang()]);
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App api={api} embedded={embedded} />
  </StrictMode>,
);
