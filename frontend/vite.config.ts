import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import { firstScreen } from "./src/page/first.ts";

const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));

export default defineConfig({
  server: { host: "127.0.0.1", fs: { allow: [".", "../policies"] } },
  build: { target: "es2022", modulePreload: { polyfill: false } },
  worker: { format: "es" },
  plugins: [
    {
      name: "first-screen",
      transformIndexHtml: (html) => html.replace("<!--claims-->", firstScreen(read("../policies/release-day.json")).claims),
    },
  ],
});
