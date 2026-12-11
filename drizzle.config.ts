import { defineConfig } from "drizzle-kit";

/**
 * Drizzle Kit config. Generates SQL migrations from src/db/schema.ts into
 * ./drizzle, applied via `cf d1 migrations apply <DB_ID> --dir drizzle`.
 */
export default defineConfig({
  dialect: "sqlite",
  driver: "d1-http",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
});
