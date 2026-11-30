// OpenNext adapter configuration for Cloudflare Workers.
//
// Stage 0 of the Workers migration: no incremental cache override yet. The app
// renders everything dynamically (no ISR, no `use cache`), so the default
// in-memory cache is enough to get a build running. R2-backed caching arrives
// with the later stages that move state off the filesystem.
import { defineCloudflareConfig } from "@opennextjs/cloudflare";

export default defineCloudflareConfig({});
