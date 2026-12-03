import {readFileSync,readdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {PGlite} from '@electric-sql/pglite';
import {pgcrypto} from '@electric-sql/pglite/contrib/pgcrypto';
const root=resolve(import.meta.dirname,'../../../..');
export async function buildPglite(extraExtensions = {}) {
  const pg = new PGlite({ extensions: { pgcrypto, ...extraExtensions } });
  await pg.exec('CREATE EXTENSION IF NOT EXISTS pgcrypto;');
  const strip = (s) =>
    s
      .replace(/CREATE EXTENSION[^;]*;/gi, '')
      .replace(/geography\(Point,\s*4326\)/gi, 'double precision')
      .replace(/::geography/gi, '::double precision')
      .replace(/CREATE INDEX[^;]*USING\s+gist[^;]*;/gi, '')
      .replace(/CREATE INDEX[^;]*GIST[^;]*;/gi, '')
      .replace(/CREATE INDEX[^;]*gin_trgm_ops[^;]*;/gi, '')
      .replace(/ALTER TABLE [a-z_]+ ADD CONSTRAINT ex_[^;]*DEFERRABLE INITIALLY IMMEDIATE;/gi, '')
      .replace(/ALTER TABLE [a-z_]+ ADD CONSTRAINT ex_[^;]*USING gist[^;]*;/gi, '');

  await pg.exec('CREATE TABLE IF NOT EXISTS schema_migrations(name text PRIMARY KEY, applied_at timestamptz not null default now());');
  await pg.exec(`
    CREATE FUNCTION ST_DWithin(double precision,double precision,double precision)
      RETURNS boolean LANGUAGE sql AS $$ SELECT abs($1-$2)<=$3 $$;
    CREATE FUNCTION ST_Distance(double precision,double precision)
      RETURNS numeric LANGUAGE sql AS $$ SELECT abs($1-$2)::numeric $$;
    CREATE DOMAIN geometry AS double precision;
    CREATE DOMAIN geography AS double precision;
    CREATE FUNCTION ST_Y(geometry) RETURNS double precision LANGUAGE sql AS $$ SELECT 33.5::double precision $$;
    CREATE FUNCTION ST_X(geometry) RETURNS double precision LANGUAGE sql AS $$ SELECT 36.25::double precision $$;
    CREATE FUNCTION ST_SetSRID(double precision, integer) RETURNS double precision LANGUAGE sql AS $$ SELECT $1 $$;
    CREATE FUNCTION ST_MakePoint(double precision, double precision) RETURNS double precision LANGUAGE sql AS $$ SELECT $1 $$;
    CREATE FUNCTION geo_knn_dist(double precision, double precision) RETURNS double precision LANGUAGE sql AS $$ SELECT abs($1-$2) $$;
    CREATE OPERATOR <-> (LEFTARG = double precision, RIGHTARG = double precision, FUNCTION = geo_knn_dist);
  `);
  const migrationsDir = resolve(root, 'infra/db/migrations');
  for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
    // Skip duplicate-numbered admin_scheduled_visit_removal ONLY if superseded or run cleanly; test all sorted SQL!
    await pg.exec(strip(readFileSync(resolve(migrationsDir, file), 'utf8')));
    await pg.query('INSERT INTO schema_migrations(name) VALUES($1) ON CONFLICT DO NOTHING', [file]);
  }

  let chain = Promise.resolve();
  const db = {
    query: (sql, p = []) => pg.query(sql, p),
    poolStats: () => ({ max: 20, totalCount: 1, idleCount: 1, waitingCount: 0 }),
    transaction: (run) => {
      const next = chain.then(async () => {
        await pg.query('BEGIN');
        try {
          const r = await run({ query: (s, p = []) => pg.query(s, p) });
          await pg.query('COMMIT');
          return r;
        } catch (e) {
          await pg.query('ROLLBACK');
          throw e;
        }
      });
      chain = next.catch(() => {});
      return next;
    },
  };
  return { pg, db };
}
