/**
 * @covanto/js: open a Covanto checkout over any page.
 *
 *   const checkout = Covanto.open({
 *     url: session.checkout_url,         // from your server, never built in the browser
 *     onComplete: () => location.assign("/orders/123"),
 *   });
 *
 * onComplete is a hint to update the screen. Fulfil the order only after your
 * server receives the signed `checkout.session.completed` webhook or looks
 * the session up with your secret key.
 */
import { parseEmbedMessage, type EmbedMessage } from "@covanto/core/embed-protocol";

export type OpenOptions = {
  /** The session's checkout_url, as returned by the Covanto API. */
  url: string;
  onComplete?: (sessionId: string) => void;
  onClose?: () => void;
  /** Where the overlay is attached. Defaults to document.body. */
  container?: HTMLElement;
};

export type CheckoutHandle = { close: () => void };

/** Checkout hosts the SDK will load. Anything else is refused. */
const DEFAULT_HOSTS = ["https://checkout.covanto.com"];

function checkoutOrigin(url: string, allowedHosts: readonly string[]): string {
  const u = new URL(url);
  const local = (u.hostname === "localhost" || u.hostname === "127.0.0.1") && u.protocol === "http:";
  if (!allowedHosts.includes(u.origin) && !local) throw new Error("Covanto: checkout URL is not a Covanto checkout");
  return u.origin;
}

export function open(opts: OpenOptions, allowedHosts: readonly string[] = DEFAULT_HOSTS): CheckoutHandle {
  const origin = checkoutOrigin(opts.url, allowedHosts);
  const doc = document;
  const host = opts.container ?? doc.body;

  const overlay = doc.createElement("div");
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-label", "Checkout");
  Object.assign(overlay.style, {
    position: "fixed",
    inset: "0",
    zIndex: "2147483000",
    display: "grid",
    placeItems: "center",
    background: "rgba(12,12,14,.42)",
    backdropFilter: "blur(6px)",
    padding: "16px",
  } satisfies Partial<CSSStyleDeclaration>);

  const frame = doc.createElement("iframe");
  frame.src = opts.url;
  frame.title = "Checkout";
  // Only what checkout needs. No top navigation: the frame can't redirect the store.
  frame.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms allow-popups");
  frame.setAttribute("allow", "clipboard-write");
  frame.referrerPolicy = "strict-origin";
  Object.assign(frame.style, {
    width: "100%",
    maxWidth: "440px",
    height: "640px",
    maxHeight: "calc(100vh - 32px)",
    border: "0",
    borderRadius: "24px",
    boxShadow: "0 30px 80px -30px rgba(0,0,0,.45)",
    background: "transparent",
    transition: "height .15s ease",
  } satisfies Partial<CSSStyleDeclaration>);
  overlay.appendChild(frame);

  const previousOverflow = doc.documentElement.style.overflow;
  doc.documentElement.style.overflow = "hidden";
  let sessionId: string | null = null;
  let closed = false;

  function onMessage(ev: MessageEvent): void {
    // Only the frame we opened, from the checkout origin, with a well-formed message.
    if (ev.origin !== origin || ev.source !== frame.contentWindow) return;
    const msg: EmbedMessage | null = parseEmbedMessage(ev.data);
    if (!msg) return;
    if (sessionId && msg.sessionId !== sessionId) return;
    sessionId = msg.sessionId;
    if (msg.type === "resize") frame.style.height = `${msg.height}px`;
    else if (msg.type === "completed") opts.onComplete?.(msg.sessionId);
    else if (msg.type === "closed") close();
  }
  function onKey(ev: KeyboardEvent): void {
    if (ev.key === "Escape") close();
  }
  function close(): void {
    if (closed) return;
    closed = true;
    window.removeEventListener("message", onMessage);
    doc.removeEventListener("keydown", onKey);
    overlay.remove();
    doc.documentElement.style.overflow = previousOverflow;
    opts.onClose?.();
  }

  window.addEventListener("message", onMessage);
  doc.addEventListener("keydown", onKey);
  overlay.addEventListener("click", (ev) => {
    if (ev.target === overlay) close();
  });
  host.appendChild(overlay);
  return { close };
}

export const Covanto = { open };
export default Covanto;
