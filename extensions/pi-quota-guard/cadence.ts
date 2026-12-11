/** Healthy automatic provider reads share this TTL across sessions; explicit checks may fetch sooner. */
export const QUOTA_FETCH_INTERVAL_MS = 5 * 60_000;
/** Presentation grace covers the 30-second poll and bounded provider IO. Not reset/continue authority. */
export const QUOTA_DISPLAY_STALE_MS = QUOTA_FETCH_INTERVAL_MS + 60_000;
