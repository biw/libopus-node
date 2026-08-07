import { defineConfig } from "vite-plus";

const ignoredPaths = [".context/**", "build/**", "dist/**", "libopus/opus/**", "prebuilds/**"];

export default defineConfig({
  fmt: {
    ignorePatterns: ignoredPaths,
  },
  lint: {
    ignorePatterns: ignoredPaths,
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
  pack: {
    clean: true,
    dts: true,
    entry: ["src/index.ts"],
    format: ["esm"],
    minify: true,
    outExtensions: () => ({
      dts: ".d.ts",
      js: ".js",
    }),
    platform: "node",
    sourcemap: true,
    target: "node24",
  },
});
