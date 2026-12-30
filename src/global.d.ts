/// <reference types="vite/client" />

// App version, injected from package.json at build time (see vite.config.ts).
declare const __APP_VERSION__: string;
/** What the newest releases brought, from their commits (scripts/release-log.mjs). */
declare const __RELEASE_LOG__: readonly { version: string; date: string; title: string; changes: readonly string[] }[];
