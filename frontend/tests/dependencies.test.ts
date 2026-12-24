// The page ships nothing third-party. This fails when a package, or a file from another server,
// finds a way back in. The build checks the finished bundle as well, in vite.config.ts.

import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";

process.chdir(new URL("..", import.meta.url).pathname);
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));

test("every package is for development only", () => {
  const manifest = json("package.json");
  for (const kind of ["dependencies", "optionalDependencies", "peerDependencies", "bundleDependencies"])
    assert.equal(manifest[kind], undefined, `package.json has ${kind}`);
  const { "": _page, ...packages } = json("package-lock.json").packages as Record<string, { dev?: true; devOptional?: true }>;
  const shipped = Object.entries(packages).filter(([, { dev, devOptional }]) => !dev && !devOptional);
  assert.deepEqual(shipped, []);
});

test("the page loads only its own files", () => {
  const files = globSync(["index.html", "src/**/*.{ts,js,css}", "public/**/*.{js,css,html}"]);
  assert.ok(files.length > 20);
  const loads = /(?:\bfrom|\bimport|\brequire|\bURL\(|\burl\(|<script[^>]* src=|<link[^>]* href=)[\s(]*["']([^"'\n$(]+)["']/g;
  for (const file of files) {
    const named = [...readFileSync(file, "utf8").matchAll(loads)].map(([, name]) => name!);
    const foreign = named.filter((name) => !/^(?:\.{1,2}\/|\/(?!\/))/.test(name) || name.includes("node_modules"));
    assert.deepEqual(foreign, [], file);
  }
});
