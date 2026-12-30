import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react-swc";
import path from "path";

// Component/render tests (Phase 2 of specs/plans/frontend-performance-testing.md).
// Separate config so the production vite.config.ts stays untouched.
// Run with `npm run test:ui`.
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./tests/ui/setup.ts"],
    include: ["tests/ui/**/*.test.{ts,tsx,js}"],
    css: false,
  },
});
