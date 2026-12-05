import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/**
 * Where the API is in development. Port 3000 is the default and is often
 * taken, so `SENTRELLO_API_URL` moves it without editing this file.
 *
 * The proxy forwards `Host` and `Origin` exactly as the browser sent them, on
 * purpose. The server takes sign-ins and signed-in changes from
 * `SENTRELLO_BASE_URL` only, and that setting is the address the browser
 * uses: this dev server's. Development then follows the rule production
 * does, with nothing rewritten on the way through.
 */
const API = (process.env.SENTRELLO_API_URL ?? "http://localhost:3000").replace(
  /\/+$/,
  "",
);

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    // the SPA talks to the Hono API; same origin in production
    proxy: {
      "/api": API,
      // A module's screens are built files the host serves, not part of this
      // application's bundle. Without this they 404 in development, the screen
      // never registers, and every optional module looks broken in the one
      // place anybody would notice — which is how they went unlooked-at.
      "/modules": API,
      /*
       * The paths the server owns that are not `/api`, which development did
       * not have and a deployed instance does.
       *
       * In production nginx proxies *everything* to the app and the app serves
       * the built bundle itself, so one origin answers both. In development
       * Vite serves the bundle and forwards only what is listed here — so a
       * customer's own account page, a portal link, a shared template's logo
       * and `/healthz` all came back as the application shell. Which looks like
       * a working page: 200, HTML, a blank screen.
       *
       * That is why the screens walk could not run against its own default
       * target. `playwright.config.ts` points at `http://localhost:5173`, and
       * `global-setup.ts` opens `/healthz` and parses it as JSON — it got
       * `<!doctype`.
       *
       * **Anchored, because a prefix is not a path.** Vite matches a plain
       * string key as a prefix, so `"/account"` also matched `/accounting-money`,
       * `/accounting-journal`, `/accounting-summary` and `/accounting-accounts`
       * — four screens forwarded to a server that has no such route, which
       * answers 404, which renders as a white page. The sentence above this one
       * said a path that is both would have to be listed more precisely than a
       * prefix, and then listed a prefix.
       *
       * A key beginning `^` is a regular expression, so these match the path
       * exactly or the path with something under it, and nothing that merely
       * starts with the same letters.
       */
      "^/healthz$": API,
      "^/account(/|$)": API,
      "^/portal(/|$)": API,
      "^/share(/|$)": API,
      "^/unsubscribe(/|$)": API,
    },
  },
  build: { outDir: "dist" },
});
