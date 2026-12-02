import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Pi 1.7 also replaces extension instances on session switches and forks.
 * Older Pi versions keep the same instance on those transitions.
 */
export function onReloadShutdown(pi: ExtensionAPI, cleanup: () => void): void {
  pi.on("session_shutdown", (event) => {
    if (typeof pi.registerToolRenderer === "function" || event?.reason === "reload") {
      cleanup();
    }
  });
}
