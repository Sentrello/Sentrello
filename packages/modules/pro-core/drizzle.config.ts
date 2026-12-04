import { defineConfig } from "drizzle-kit";

export default defineConfig({
  schema: [
    "./src/workflow-schema.ts",
    "./src/mailbox-schema.ts",
    "./src/trash-schema.ts",
    "./src/formula-schema.ts",
  ],
  out: "./drizzle",
  dialect: "postgresql",
  dbCredentials: { url: process.env.DATABASE_URL ?? "" },
});
