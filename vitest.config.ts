import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import path from "node:path";

/**
 * Runs tests inside the real workerd runtime via the @cloudflare/vitest-plugin
 * Vite plugin, with bindings from cloudflare.config.ts. Migrations are read
 * from ./drizzle at config time (Node context) and compiled into the test
 * worker; a setup hook (test/apply-migrations.ts) applies them to the isolated
 * per-run D1 so auth flows hit a real SQLite schema.
 */
export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(__dirname, "drizzle"));

  return {
    resolve: {
      alias: {
        "@": path.resolve(__dirname, "src"),
      },
    },
    define: { __TEST_MIGRATIONS__: JSON.stringify(migrations) },
    plugins: [
      cloudflareTest({
        config: true,
        miniflare: {
          bindings: {
            APP_ENV: "development",
            PORTAL_ORIGIN: "https://portal.trackdub.com",
            BETTER_AUTH_SECRET: "test-secret-value-at-least-16-chars-long",
            ADMIN_API_TOKEN: "test-admin-token-at-least-16-chars-long",
          },
        },
      }),
    ],
    test: {
      // Excludes test/activation/** — that suite runs under its own D1 schema
      // and bindings via vitest.activation.config.ts (`npm run test:activation`).
      include: ["test/*.test.ts"],
      setupFiles: ["./test/apply-migrations.ts"],
    },
  };
});
