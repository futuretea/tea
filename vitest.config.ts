import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    exclude: ["node_modules", "dist"],
    setupFiles: ["tests/setup/network-deny.mjs"],
    testTimeout: 30000,
    hookTimeout: 30000
  }
});
