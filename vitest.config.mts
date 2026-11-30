import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The tests run the app's code in the Workers runtime against fakes of NetSuite and of the
// store API (test/helpers), so they need no store login and no NetSuite account
export default defineConfig({
  plugins: [
    cloudflareTest({
      miniflare: {
        compatibilityDate: "2023-05-18",
        // Reports a rejection as unhandled only if nothing has handled it by the end of the
        // microtask queue. Without it, a rejection handled one step later fails the run
        compatibilityFlags: ["unhandled_rejection_after_microtask_checkpoint"],
        bindings: {
          SWELL_STORE_ID: "test-store",
          SWELL_SESSION_ID: "",
          SWELL_API_BASE_URL: "",
          SWELL_APP_ID: "netsuite",
          SWELL_ENVIRONMENT: "test",
        },
      },
    }),
  ],
  test: {
    globals: true,
    // The Workers runtime cannot read Vitest's module cache from disk
    fsModuleCache: false,
    include: ["test/**/*.test.ts"],
    exclude: ["node_modules"],
    setupFiles: ["./test/setup-globals.ts"],
  },
});
