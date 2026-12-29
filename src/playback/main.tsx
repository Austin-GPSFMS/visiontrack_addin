/**
 * Entry point for the Camera Playback Map Add-In (Trips History page).
 *
 * MyGeotab calls every installed Map Add-In's entry function when the page
 * opens, whether or not its tab is clicked. Nothing here talks to MyGeotab or
 * the camera service until the panel is actually on screen (see `useVisible`
 * in App.tsx), so opening Trips History costs nothing.
 */
import { createRoot } from "react-dom/client";
import App from "./App";
import type { PlaybackOptions } from "./App";
import type { IMapAddInService } from "./service";
import "./styles.css";

export function gpsfmsCameraPlaybackMount(elt: HTMLElement, service: IMapAddInService, opts?: PlaybackOptions): void {
  elt.classList.add("vtp-root");
  createRoot(elt).render(<App service={service} elt={elt} opts={opts} />);
}

/**
 * Registration. `geotab.addin` is READ-ONLY inside the map add-in iframe:
 * never assign to it, only add our own key.
 */
const w = window as unknown as { geotab?: { addin?: Record<string, (elt: HTMLElement, service: IMapAddInService) => void> } };
const geotab = w.geotab ?? (w.geotab = {});
const addin = geotab.addin ?? (geotab.addin = {});
addin.gpsfmsCameraPlayback = (elt, service) => {
  try {
    gpsfmsCameraPlaybackMount(elt, service);
  } catch (e) {
    console.error("[CameraPlayback] start failed:", e);
  }
};
