import { transform } from "esbuild";
import { defineConfig, type Plugin } from "vitest/config";

/**
 * Compile `src/` the way tsx does when the tool really runs: esbuild with `keepNames`, which wraps
 * named functions in `__name()`. A function sent into the page (`page.evaluate`) that defines one
 * then fails there with "__name is not defined"; without this, the tests would never see it.
 */
const likeTsx: Plugin = {
  name: "compile-like-tsx",
  enforce: "pre",
  async transform(code, id) {
    if (!/[\\/]src[\\/].*\.tsx?$/.test(id)) return null;
    const out = await transform(code, { loader: id.endsWith("x") ? "tsx" : "ts", format: "esm", target: "es2023", keepNames: true, sourcemap: true, sourcefile: id });
    return { code: out.code, map: out.map };
  },
};

export default defineConfig({ plugins: [likeTsx], test: { include: ["test/**/*.test.ts"], testTimeout: 60_000, hookTimeout: 60_000 } });
