import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { FROM_SERVER } from "../src/lang/server";

const src = join(dirname(fileURLToPath(import.meta.url)), "../src");

/** Every English text the checkout can show: t("…"), <T k="…">, label lists read through t(), and the server's words. */
export function allKeys(): string[] {
  const keys = new Set<string>(FROM_SERVER);
  for (const f of readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => /\.tsx?$/.test(f) && !f.startsWith("lang") && f !== "i18n.tsx")) {
    const walk = (n: ts.Node, listed: boolean): void => {
      if (ts.isCallExpression(n) && n.expression.getText() === "t") {
        const a = n.arguments[0];
        if (a && ts.isStringLiteral(a)) keys.add(a.text);
      }
      if (ts.isJsxAttribute(n) && n.name.getText() === "k" && n.initializer) {
        const i = ts.isJsxExpression(n.initializer) ? n.initializer.expression : n.initializer;
        if (i && ts.isStringLiteral(i)) keys.add(i.text);
      }
      if (ts.isVariableDeclaration(n) && /^(CHOICES|FACES|FEE_TEXT)$/.test(n.name.getText())) listed = true;
      if (listed && ts.isPropertyAssignment(n) && ts.isStringLiteral(n.initializer) && /^(label|hint|low|medium|high)$/.test(n.name.getText())) keys.add(n.initializer.text);
      n.forEachChild((c) => walk(c, listed));
    };
    // Read each file as what it is: a plain .ts file read as .tsx loses everything after a generic arrow function.
    walk(ts.createSourceFile(f, readFileSync(join(src, f), "utf8"), ts.ScriptTarget.Latest, true, f.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS), false);
  }
  return [...keys];
}

/** Words written straight into a screen, which no language could change. */
export function untranslated(): string[] {
  const out: string[] = [];
  for (const f of readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".tsx") && f !== "i18n.tsx")) {
    const walk = (n: ts.Node): void => {
      if (ts.isJsxText(n) && /[A-Za-z]{2}/.test(n.text)) out.push(`${f}: ${n.text.trim()}`);
      if (ts.isJsxAttribute(n) && /^(aria-label|title|placeholder|alt|label|busyLabel|doneLabel)$/.test(n.name.getText()) && n.initializer && ts.isStringLiteral(n.initializer) && /[a-z]{2}/i.test(n.initializer.text)) out.push(`${f}: ${n.initializer.text}`);
      n.forEachChild(walk);
    };
    walk(ts.createSourceFile(f, readFileSync(join(src, f), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX));
  }
  return out;
}
