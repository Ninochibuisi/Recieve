import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { demoApi } from "./demo-api";
import { httpApi, takeCheckoutToken } from "./http-api";
import { installDemoWallet } from "./wallet/demo-wallet";
// Fonts are bundled at build time, never fetched from a third party at runtime.
import "@fontsource-variable/inter/wght.css";
import "@fontsource-variable/sora/wght.css";
import "@fontsource-variable/manrope/wght.css";
import "@fontsource-variable/jetbrains-mono/wght.css";
import "./styles.css";

const params = new URLSearchParams(location.search);
const sessionId = params.get("session") ?? "";
const embedded = window.parent !== window;
const token = takeCheckoutToken();

// A checkout link carries its token: talk to the real API. Without one, run the demo.
let api;
if (token) {
  api = httpApi(token);
} else {
  installDemoWallet();
  api = demoApi(/^[A-Za-z0-9_-]{8,64}$/.test(sessionId) ? sessionId : "sess_demo000001", { testMode: params.get("mode") === "test" });
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App api={api} embedded={embedded} />
  </StrictMode>,
);
