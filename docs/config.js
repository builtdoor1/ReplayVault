/* ReplayVault site configuration.
 *
 * This file is loaded before app.js and is the ONLY thing you need to edit
 * to point the site at a real backend.
 */
window.RV_CONFIG = {
  /* Base URL of the ReplayVault API (the Cloudflare Worker), WITHOUT a
   * trailing slash. Example:
   *
   *   API_BASE: "https://replayvault-api.myaccount.workers.dev"
   *
   * DEMO MODE: leave this as "" (empty string) and the site runs entirely
   * off the bundled demo-data.json — no backend required. A dismissible
   * banner marks the data as fake, and Download buttons become inert
   * (tooltip "demo") since there are no real files behind them.
   * Setting a real URL switches demo mode off; no other changes needed. */
  API_BASE: "https://replayvault-api.builtdor.workers.dev",

  /* Footer "Get the mod" link. Leave "" until there is a public release
   * page (Modrinth / GitHub Releases); the link shows a "coming soon"
   * notice while empty. */
  MOD_DOWNLOAD_URL: "https://github.com/builtdoor1/ReplayVault/releases/tag/v0.1.0-alpha"
};
