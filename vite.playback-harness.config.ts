import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

/** Stand-alone dev page (dev-playback/index.html): a fake Trips History `service` and camera service with made-up data. */
export default defineConfig({
  root: "dev-playback",
  base: "",
  plugins: [react()],
  build: { outDir: "../dist-playback-harness", emptyOutDir: false, sourcemap: false },
  server: { port: 5175, strictPort: false },
});
