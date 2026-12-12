import { spawn, type ChildProcess } from "node:child_process";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { APP_PORT, DEV_UI_PORT } from "../src/server/ports.js";

/** `pnpm run app:dev` starts the API server too (restarting on source changes) and stops it on exit. */
function apiServer(): Plugin {
  let child: ChildProcess | undefined;
  // Its own process group, so stopping it also stops the tsx watcher and the server under pnpm.
  const stop = () => {
    if (child?.pid && child.exitCode === null) {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        // already gone
      }
    }
  };
  return {
    name: "pipeline-api-server",
    apply: "serve",
    configureServer(server) {
      child = spawn("pnpm", ["exec", "tsx", "watch", "src/server/main.ts", "--dev"], { stdio: "inherit", detached: true });
      server.httpServer?.on("close", stop);
      process.on("exit", stop);
      // A signal ends the process without an "exit" event, and the detached group misses the terminal's Ctrl-C.
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
        process.once(signal, () => {
          stop();
          process.exit(130);
        });
      }
    },
  };
}

export default defineConfig({
  root: import.meta.dirname,
  plugins: [react(), apiServer()],
  server: {
    port: DEV_UI_PORT,
    strictPort: true, // the API server's Origin allowlist names this port
    proxy: {
      // changeOrigin sends the API server's own Host, which its Host check requires.
      "/api": { target: `http://127.0.0.1:${APP_PORT}`, changeOrigin: true },
    },
  },
  build: { outDir: "dist", emptyOutDir: true },
});
