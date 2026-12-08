import { defineConfig } from "@trigger.dev/sdk/v3";

export default defineConfig({
  project: process.env.TRIGGER_PROJECT_REF || "proj_usbktuyehwitdsfclzbx",
  runtime: "node-22",
  dirs: ["./src/trigger"],
  maxDuration: 300,
  build: {
    external: ["@resvg/resvg-wasm", "geist", "katex"],
  },
  retries: {
    enabledInDev: true,
    default: {
      maxAttempts: 3,
      minTimeoutInMs: 1_000,
      maxTimeoutInMs: 30_000,
      factor: 2,
    },
  },
});
