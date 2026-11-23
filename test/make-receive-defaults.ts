// Writes test/fixtures/receive-defaults.json from the client's policy engine (see receive-defaults-spec.ts).
import { writeFileSync } from 'node:fs';
import { buildReceiveDefaults } from './receive-defaults-spec';

const out = new URL('./fixtures/receive-defaults.json', import.meta.url);
const spec = buildReceiveDefaults();
writeFileSync(out, JSON.stringify(spec, null, 2) + '\n');
console.log(`wrote ${spec.rules.length} rules and ${spec.vectors.length} vectors`);
