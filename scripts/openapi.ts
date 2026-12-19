// Write the OpenAPI 3.1 document (generated from the live route table) to docs/openapi.json.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { configFromEnv } from '../src/config.ts';
import { openPglite, migrate } from '../src/db.ts';
import { createRuntime } from '../src/runtime.ts';
import { openapi } from '../src/api/app.ts';

const db = await openPglite();
await migrate(db);
const rt = await createRuntime(configFromEnv({}), { db, masterKey: randomBytes(32) });
const out = path.resolve(import.meta.dirname, '..', 'docs', 'openapi.json');
fs.writeFileSync(out, JSON.stringify(openapi(rt.app.routeDocs), null, 2) + '\n');
console.log(`wrote ${out} (${Object.keys(openapi(rt.app.routeDocs).paths).length} paths)`);
await rt.close();
await db.close();
