import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App, GoBack } from "./App";
import type { DemoCard, DemoHold, DemoLocal } from "./demo-api";
import { httpApi, takeCheckoutToken } from "./http-api";
import { startLang } from "./i18n";
// Fonts are bundled at build time, never fetched from a third party at runtime.
import "@fontsource-variable/geist/wght.css";
import "@fontsource-variable/geist-mono/wght.css";
import "./styles.css";

const isDemoLocal = (v: string | null): v is DemoLocal => v === "well" || v === "no" || v === "help" || v === "nobody";
const isDemoCard = (v: string | null): v is DemoCard => v === "well" || v === "stay";
const isDemoHold = (v: string | null): v is DemoHold => v === "offer" || v === "sent";
const params = new URLSearchParams(location.search);
const sessionId = params.get("session") ?? "";
const embedded = window.parent !== window;
const token = takeCheckoutToken();

// A checkout link carries its token: talk to the real API. Without one, run the demo.
async function demo() {
  const [{ demoApi }, { installDemoWallet }] = await Promise.all([import("./demo-api"), import("./wallet/demo-wallet")]);
  installDemoWallet();
  return demoApi(/^[A-Za-z0-9_-]{8,64}$/.test(sessionId) ? sessionId : "sess_demo000001", { testMode: params.get("mode") === "test", ...(isDemoLocal(params.get("local")) ? { local: params.get("local") as DemoLocal } : {}), ...(isDemoCard(params.get("card")) ? { card: params.get("card") as DemoCard } : {}), ...(isDemoHold(params.get("hold")) ? { hold: params.get("hold") as DemoHold } : {}) });
}

// Back from a card page that opened in its own tab: the checkout itself is still in the shop's page, in the other one.
const back = params.get("card");
const spareTab = !token && sessionId && (back === "back" || back === "left");
if (token && back) history.replaceState(null, "", `${location.pathname}?session=${encodeURIComponent(sessionId)}`);
const [api] = await Promise.all([token ? httpApi(token) : spareTab ? null : demo(), startLang()]);
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {api ? <App api={api} embedded={embedded} cardLeft={back === "left"} /> : <GoBack />}
  </StrictMode>,
);
