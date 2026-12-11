import { defineConfig } from "drizzle-kit";

/**
 * Drizzle Kit config for the activation Worker's D1 (separate database from
 * the portal's). Generates SQL migrations from src/activation/schema.ts into
 * ./drizzle-activation, applied via `cf d1 migrations apply <DB_ID> --dir drizzle-activation`.
 */
export default defineConfig({
  dialect: "sqlite",
  driver: "d1-http",
  schema: "./src/activation/schema.ts",
  out: "./drizzle-activation",
});
