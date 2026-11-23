// End to end on a local anvil chain: receiver creates keys and registers, sender pays twice
// (by meta-address and by plain address via the registry), receiver scans and withdraws with the guards.
import { chromium } from 'playwright-core';
import { createPublicClient, http, formatEther } from 'viem';
import { foundry } from 'viem/chains';
const BASE = process.argv[2] ?? 'http://localhost:4180';
const pub = createPublicClient({ chain: foundry, transport: http('http://127.0.0.1:8545') });
const accts = await pub.request({ method: 'eth_accounts' });
const [SENDER, RECEIVER] = accts;
const FRESH = '0x00000000000000000000000000000000000ff1e5';
const shots = process.argv[3] ?? '/tmp';

const injected = (acct) => `
  (() => {
    const ACCT = '${acct}';
    const rpc = async (method, params) => {
      const r = await fetch('http://127.0.0.1:8545', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: params || [] }) });
      const j = await r.json();
      if (j.error) { const e = new Error(j.error.message); e.code = j.error.code; throw e; }
      return j.result;
    };
    const provider = {
      request: async ({ method, params }) => {
        if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [ACCT];
        if (method === 'wallet_switchEthereumChain') return null;
        if (method === 'eth_sendTransaction') { params[0] = { ...params[0], from: ACCT }; }
        return rpc(method, params);
      },
      on: () => {}, removeListener: () => {},
    };
    window.ethereum = provider;
    window.addEventListener('eip6963:requestProvider', () =>
      window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: { info: { uuid: 'test-wallet', name: 'Test Wallet', icon: '', rdns: 'test' }, provider } })));
  })();`;

const b = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
async function session(acct, width = 1100) {
  const ctx = await b.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, colorScheme: 'dark' });
  await ctx.addInitScript(injected(acct));
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log('PAGE ERROR', e.message));
  await page.goto(`${BASE}/?dev=1`, { waitUntil: 'networkidle' });
  await page.click('button:has-text("Test Wallet")');
  await page.waitForSelector('.chip:has-text("Local")');
  return { ctx, page };
}

// A. receiver: keys + registry
let { ctx, page } = await session(RECEIVER);
await page.click('button:has-text("Create my keys")');
await page.waitForSelector('.meta code', { timeout: 20000 });
const uri = (await page.textContent('.meta code')).trim();
console.log('receiver meta-address', uri.slice(0, 30) + '…');
await page.click('button:has-text("Register on Local")');
await page.waitForSelector('text=Registered for', { timeout: 20000 });
await page.screenshot({ path: `${shots}/c1_keys.png`, fullPage: true });
await ctx.close();

// B. sender: pay by meta-address, then by plain address through the registry
({ ctx, page } = await session(SENDER));
await page.click('button[role=tab]:has-text("Send")');
await page.fill('#send-to', uri);
await page.waitForSelector('text=found via meta-address');
await page.fill('#send-amount', '0.05');
await page.click('button:has-text("Send 0.05 ETH")');
await page.waitForSelector('text=Done. Only the receiver', { timeout: 30000 });
await page.screenshot({ path: `${shots}/c2_sent.png`, fullPage: true });
await page.fill('#send-to', RECEIVER);
await page.waitForSelector('text=found via registry', { timeout: 15000 });
await page.fill('#send-amount', '0.03');
await page.click('button:has-text("Send 0.03 ETH")');
await page.waitForFunction(() => document.querySelectorAll('.result .ok').length > 0 && document.body.innerText.includes('0.03'), null, { timeout: 30000 });
await page.waitForSelector('text=Done. Only the receiver', { timeout: 30000 });
await ctx.close();

// C. receiver: scan, guards, withdraw
({ ctx, page } = await session(RECEIVER));
await page.click('button:has-text("Create my keys")');
await page.waitForSelector('.meta code');
await page.selectOption('select[aria-label="How far back"]', 'all');
await page.click('button:has-text("Find my payments")');
await page.waitForSelector('.pay', { timeout: 30000 });
await page.waitForFunction(() => !document.body.innerText.includes('…\nWithdraw'), null, { timeout: 15000 }).catch(() => {});
const pays = await page.$$eval('.pay .pay-right .mono', (els) => els.map((e) => e.textContent));
console.log('payments found:', pays.join(' | '));
await page.click('.pay >> nth=0 >> button:has-text("Withdraw")');
await page.fill('.withdraw input', RECEIVER);
await page.waitForSelector('.chk.block');
const h1 = await page.textContent('.chk.block');
const disabledH1 = await page.isDisabled('.withdraw button:has-text("Withdraw")');
console.log('H1 check:', h1.trim().slice(0, 60), '| withdraw disabled:', disabledH1);
await page.fill('.withdraw input', SENDER);
await page.waitForSelector('.chk.warn');
console.log('H2 check:', (await page.textContent('.chk.warn')).trim().slice(0, 60));
await page.fill('.withdraw input', FRESH);
await page.waitForSelector('text=you receive');
const warns = await page.$$eval('.chk.warn', (els) => els.map((e) => e.textContent.trim().slice(0, 40)));
console.log('warnings for fresh destination:', warns);
if (warns.length) await page.check('.ack input');
await page.screenshot({ path: `${shots}/c3_withdraw.png`, fullPage: true });
await page.click('.withdraw button.primary:has-text("Withdraw")');
await page.waitForSelector('text=Sent:', { timeout: 30000 });
await page.waitForTimeout(1500);
const bal = await pub.getBalance({ address: FRESH });
console.log('fresh destination balance:', formatEther(bal), 'ETH');
await page.screenshot({ path: `${shots}/c4_done.png`, fullPage: true });
await ctx.close();
await b.close();
