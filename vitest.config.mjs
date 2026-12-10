// The end-to-end tests run the real kd-hook: test/global-setup.ts builds it once per run.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["test/global-setup.ts"],
  },
});
