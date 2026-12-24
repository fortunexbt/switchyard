import { readFileSync } from "node:fs";
import { defineConfig, type Plugin } from "vite";
import { firstScreen } from "./src/page/first.ts";

const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));

const first = firstScreen(read("../policies/release-day.json"));

/** What may ship: this folder's own files and the policy the page opens with. */
const ours = ["index.html", "src/", "../policies/"].map((path) => new URL(path, import.meta.url).pathname);

/** Stops the build if a module from a package, or one the bundler adds, would ship. */
const onlyOurCode = (): Plugin => ({
  name: "only-our-code",
  generateBundle(_, bundle) {
    const modules = Object.values(bundle).flatMap((file) => (file.type === "chunk" ? Object.keys(file.modules) : []));
    const foreign = modules.filter((id) => !ours.some((path) => id.startsWith(path)));
    if (foreign.length) this.error(`This would ship code that isn't ours: ${foreign.join(", ")}`);
  },
});

export default defineConfig({
  define: { FIRST_PROOFS: JSON.stringify(first.proofs) },
  server: { host: "127.0.0.1", fs: { allow: [".", "../policies"] } },
  build: { target: "es2022", modulePreload: { polyfill: false } },
  worker: { format: "es", plugins: () => [onlyOurCode()] },
  plugins: [
    onlyOurCode(),
    {
      name: "first-screen",
      transformIndexHtml: (html) => html.replace("<!--claims-->", first.claims),
    },
  ],
});
