import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App, startUp } from "./App";
import { loadSite } from "./site";
// Fonts are bundled, never fetched from a third party.
import "@fontsource-variable/geist/wght.css";
import "@fontsource-variable/geist-mono/wght.css";
import "./styles.css";

// Who this is, which server it is, and the page they will want: asked for together, not one after another.
startUp();
void loadSite().then(() =>
  createRoot(document.getElementById("root") as HTMLElement).render(
    <StrictMode>
      <App />
    </StrictMode>,
  ),
);
