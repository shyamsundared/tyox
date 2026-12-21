import tailwind from "bun-plugin-tailwind";
import { rm } from "node:fs/promises";
import path from "node:path";

const outdir = path.join(process.cwd(), "dist");
await rm(outdir, { recursive: true, force: true });

const entrypoints = [...new Bun.Glob("src/**/*.html").scanSync()];

const result = await Bun.build({
  entrypoints,
  outdir,
  plugins: [tailwind],
  minify: true,
  // lets the syntax highlighter load in its own file the first time the code tab opens
  splitting: true,
  target: "browser",
  sourcemap: "linked",
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
});

if (!result.success) {
  throw new Error(result.logs.map((log) => log.toString()).join("\n"));
}

// a static host like vercel has no server to fill in the backend url when a page is served
// (that's what src/index.ts does), so it goes into the built html instead. without
// TYOX_API_URL the placeholder stays, and src/index.ts can still fill it in at runtime
const apiUrl = process.env.TYOX_API_URL;
if (apiUrl) {
  const indexPath = path.join(outdir, "index.html");
  const html = await Bun.file(indexPath).text();
  if (!html.includes('"__TYOX_API_URL__"')) throw new Error("index.html no longer has the __TYOX_API_URL__ placeholder");
  await Bun.write(indexPath, html.replace('"__TYOX_API_URL__"', JSON.stringify(apiUrl).replace(/</g, "\\u003c")));
}

for (const output of result.outputs) {
  console.log(` ${path.relative(process.cwd(), output.path)}  ${(output.size / 1024).toFixed(1)} KB`);
}
