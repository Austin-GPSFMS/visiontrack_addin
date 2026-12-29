import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

/**
 * Second build: the Camera Playback **Map Add-In** for the Trips History page.
 *
 * MyGeotab injects `mapScript.src` and `mapScript.style` into the page's
 * shared add-in iframe, so this is ONE classic (IIFE) script and ONE
 * stylesheet with fixed names, written next to the page add-in's files. It
 * runs AFTER the main build (which empties dist/), see "build" in package.json.
 */
export const PUBLIC_BASE = "https://austin-gpsfms.github.io/visiontrack_addin/dist/";

export default defineConfig({
  base: PUBLIC_BASE,
  plugins: [react()],
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  build: {
    outDir: "dist",
    emptyOutDir: false,
    sourcemap: true,
    cssCodeSplit: false,
    chunkSizeWarningLimit: 1500,
    rollupOptions: {
      input: "src/playback/main.tsx",
      output: {
        format: "iife",
        name: "gpsfmsCameraPlaybackBundle",
        inlineDynamicImports: true,
        entryFileNames: "camera-playback.js",
        assetFileNames: (info) => (info.name && info.name.endsWith(".css") ? "camera-playback.css" : "assets/[name]-[hash][extname]"),
      },
    },
  },
});
