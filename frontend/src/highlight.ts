import { createHighlighterCore, type HighlighterCore } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";

// shiki's default import pulls in every language and theme (several MB).
// importing only what generated projects contain keeps the bundle small,
// and the javascript engine avoids shipping a wasm file
const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  ts: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  css: "css",
  html: "html",
  json: "json",
  md: "markdown",
};

let highlighter: Promise<HighlighterCore> | null = null;

// created once on first use and shared, because loading the grammars is the slow part
function getHighlighter(): Promise<HighlighterCore> {
  highlighter ??= createHighlighterCore({
    // vs code's default dark theme, so the code looks exactly like it does in the editor
    themes: [import("shiki/themes/dark-plus.mjs")],
    langs: [
      import("shiki/langs/typescript.mjs"),
      import("shiki/langs/tsx.mjs"),
      import("shiki/langs/javascript.mjs"),
      import("shiki/langs/jsx.mjs"),
      import("shiki/langs/css.mjs"),
      import("shiki/langs/html.mjs"),
      import("shiki/langs/json.mjs"),
      import("shiki/langs/markdown.mjs"),
    ],
    engine: createJavaScriptRegexEngine(),
  });
  return highlighter;
}

// returns html with one <span class="line"> per line. shiki escapes the code itself,
// so this is safe to put in the page even though the code was written by the model
export async function highlightCode(code: string, path: string): Promise<string> {
  const extension = path.split(".").pop()?.toLowerCase() ?? "";
  const lang = LANGUAGE_BY_EXTENSION[extension] ?? "text";
  return (await getHighlighter()).codeToHtml(code, { lang, theme: "dark-plus" });
}
