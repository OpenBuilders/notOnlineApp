import 'dotenv/config';
import { defineConfig } from 'prisma/config';

// Build the URL from the same DB_* vars the app uses, so there's one set of credentials.
function mysqlUrl(database: string): string {
  const e = process.env;
  const user = encodeURIComponent(e.DB_USER ?? 'auction');
  const pass = encodeURIComponent(e.DB_PASSWORD ?? 'auction');
  return `mysql://${user}:${pass}@${e.DB_HOST ?? 'localhost'}:${e.DB_PORT ?? '3306'}/${database}`;
}

const dbName = process.env.DB_NAME ?? 'auction';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: {
    url: mysqlUrl(dbName),
    // Scratch DB used by `migrate dev` / drift checks; wiped by Prisma at will.
    shadowDatabaseUrl: mysqlUrl(process.env.DB_SHADOW_NAME ?? `${dbName}_shadow`),
  },
});
