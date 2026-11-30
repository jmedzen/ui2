// OpenNext adapter configuration for Cloudflare Workers.
//
// The app has no ISR or `use cache`; its only prerendered routes (`/` when
// SITE_URL is pinned, the manifest, the 404 page) never revalidate. The static
// assets cache serves those prerendered files straight from Workers Static
// Assets, so a page view costs no rendering CPU — important under the 10 ms
// budget of the Workers Free plan. It is read-only and needs no extra binding.
import { defineCloudflareConfig } from "@opennextjs/cloudflare";
import staticAssetsIncrementalCache from "@opennextjs/cloudflare/overrides/incremental-cache/static-assets-incremental-cache";

export default defineCloudflareConfig({
	incrementalCache: staticAssetsIncrementalCache,
	enableCacheInterception: true,
});
