import { defineCloudflareConfig } from "@opennextjs/cloudflare";
import staticAssetsIncrementalCache from "@opennextjs/cloudflare/overrides/incremental-cache/static-assets-incremental-cache";

// The app has no ISR/revalidation, so prerendered pages are served from the
// read-only Workers Static Assets cache (no R2/KV/D1 resources required).
// Switch to the R2 incremental cache if revalidation is added later.
// see https://opennext.js.org/cloudflare/caching
export default defineCloudflareConfig({
  incrementalCache: staticAssetsIncrementalCache,
});
