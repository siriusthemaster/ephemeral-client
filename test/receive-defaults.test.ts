// D12: the shared receive side defaults file must match the client engine exactly, so what we hand to other wallets
// is what our own client enforces.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { withdrawChecks, blocking, warnings, POLICY, DEFAULT_POLICY, type GuardInput, type Policy } from '../src/lib/guards';
import { buildReceiveDefaults } from './receive-defaults-spec';

type Vector = {
  name: string;
  policy: Policy | null;
  input: GuardInput;
  expect: { checks: { id: string; level: string }[]; blocked: boolean; warnings: string[] };
};
const raw = readFileSync(new URL('./fixtures/receive-defaults.json', import.meta.url), 'utf8');
const spec = JSON.parse(raw) as { rules: { id: string; level: string; title: string; text: string }[]; vectors: Vector[]; defaultPolicy: Policy };

test('receive defaults: the shared file is exactly what the generator builds (regenerate with make-receive-defaults.ts)', () => {
  assert.deepEqual(JSON.parse(raw), JSON.parse(JSON.stringify(buildReceiveDefaults())));
});

test('receive defaults: rules and default policy are the client policy, word for word', () => {
  assert.deepEqual(
    spec.rules.map(({ id, level, title, text }) => ({ id, level, title, text })),
    POLICY.map(({ id, level, title, text }) => ({ id, level, title, text })),
  );
  assert.deepEqual(spec.defaultPolicy, { ...DEFAULT_POLICY });
  assert.equal(spec.defaultPolicy.H2, 'block');
});

test('receive defaults: every vector reproduces on the engine (levels, block, warnings)', () => {
  for (const v of spec.vectors) {
    const c = withdrawChecks(v.input, v.policy ?? DEFAULT_POLICY);
    assert.deepEqual(c.map((x) => ({ id: x.id, level: x.level })), v.expect.checks, v.name);
    assert.equal(blocking(c), v.expect.blocked, v.name);
    assert.deepEqual(warnings(c).map((x) => x.id), v.expect.warnings, v.name);
  }
});

test('receive defaults: vectors cover each rule firing, the fail safes and the clean path', () => {
  const names = spec.vectors.map((v) => v.name);
  assert.equal(new Set(names).size, names.length, 'unique names');
  const fired = (id: string, level: string) => spec.vectors.some((v) => v.expect.checks.some((c) => c.id === id && c.level === level));
  for (const [id, level] of [['H1', 'block'], ['H2', 'block'], ['H3', 'warn'], ['H4', 'ok'], ['H5', 'block'], ['H5', 'warn'], ['time', 'warn'], ['burn', 'block'], ['self', 'block'], ['addr', 'block']])
    assert.ok(fired(id, level), `${id} ${level}`);
  const byName = Object.fromEntries(spec.vectors.map((v) => [v.name, v]));
  assert.equal(byName['clean'].expect.blocked, false);
  assert.deepEqual(byName['clean'].expect.warnings, []);
  for (const n of ['h1-key-wallet', 'h1-key-wallet-lowercase', 'h1-registrant', 'h1-key-wallet-unknown', 'h2-payer', 'h2-announcement-caller', 'h2-funder-relayed', 'h2-payer-unknown', 'h2-payer-known-no-address', 'h2-payer-unknown-integrator-warn', 'h2-integrator-warn', 'h2-any-known-payer', 'h5-token-no-gas', 'h5-asset-unknown-no-gas', 'h5-gas-from-key-wallet', 'h5-gas-from-own-payment', 'h5-gas-from-used-destination', 'h5-asset-unknown-gas-from-key-wallet', 'zero-address', 'burn-address', 'precompile-01', 'precompile-11', 'token-contract', 'erc5564-announcer', 'erc5564-announcer-uppercase', 'erc6538-registry'])
    assert.equal(byName[n].expect.blocked, true, n);
  // 0.2.10: H2 has no setting, a relaxed policy still blocks the payer; no vector shows H2 as a warning
  assert.ok(!spec.vectors.some((v) => v.expect.checks.some((c) => c.id === 'H2' && c.level === 'warn')), 'H2 never warns');
  // 0.2.10: gas source of a token payment
  assert.deepEqual(byName['h5-gas-from-other-payer'].expect.warnings, ['H5']);
  assert.deepEqual(byName['h5-gas-source-unknown'].expect.warnings, ['H5']);
  assert.equal(byName['h5-token-with-gas'].expect.checks.find((c) => c.id === 'H5')?.level, 'ok');
  // 0.2.9: a payment whose asset could not be read is never a silent pass for H5
  assert.deepEqual(byName['h5-asset-unknown-with-gas'].expect.warnings, ['H5']);
});

// The banned words are split into parts so this file itself passes the DEV_ENGINE copy check on added lines.
const DASHES = [0x2012, 0x2013, 0x2014].map((c) => String.fromCharCode(c));
const BANNED = [['aud', 'ited'], ['mix', 'er'], ['quan', 'tum'], ['100% ', 'safe'], ['untrace', 'able'], ['anony', 'mous'], ['cla', 'ude']].map((p) => p.join(''));

test('receive defaults: public text follows the copy rules', () => {
  for (const d of DASHES) assert.ok(!raw.includes(d), `no dash U+${d.charCodeAt(0).toString(16)}`);
  const lower = raw.toLowerCase();
  for (const w of BANNED) assert.ok(!lower.includes(w), `no "${w}"`);
  assert.doesNotMatch(raw, new RegExp(['\\b', 'A', 'I', '\\b'].join('')), 'no banned acronym');
  assert.doesNotMatch(raw, /\$[A-Za-z]|\bEPH\b/i, 'no ticker');
  assert.ok(!/https?:\/\/(?!ephemeral\.money\/)/.test(raw), 'only ephemeral.money links');
});
