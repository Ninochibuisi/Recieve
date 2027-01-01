/** Asks for the main font with the page instead of after its styles, so words don't change shape once they're on screen. */
export function firstFont() {
  let base = "/";
  return {
    name: "recievr-first-font",
    configResolved: (c) => void (base = c.base),
    transformIndexHtml: {
      order: "post",
      handler(_html, ctx) {
        const file = Object.keys(ctx.bundle ?? {}).find((f) => /geist-latin-wght-normal[^/]*\.woff2$/.test(f));
        return file ? [{ tag: "link", attrs: { rel: "preload", as: "font", type: "font/woff2", crossorigin: "", href: `${base}${file}` }, injectTo: "head" }] : [];
      },
    },
  };
}
