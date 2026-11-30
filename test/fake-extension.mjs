#!/usr/bin/env node
// Test of the browser-wallet path without a browser.
//
// It plays the part of the page plus a wallet extension: it connects an address, sends one message, and answers every
// signing request the server raises, the way Talisman or Polkadot.js would. The server never sees the key.
//
//   KEYSTORE=wallet.json PASSWORD=... FLOP=0.95 node test/fake-extension.mjs
//
// This sends a real message on FLOP Testnet and spends FLOP from that wallet.
import fs from 'node:fs';
import { ApiPromise, WsProvider } from '@polkadot/api';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import { hexToU8a, u8aToHex, u8aWrapBytes } from '@polkadot/util';

const BASE = process.env.BASE || 'http://127.0.0.1:8788';
const RPC = process.env.FLOP_RPC || 'wss://testnet.flop.network';
const FLOP = Number(process.env.FLOP || 0.95);
const PROMPT = process.env.PROMPT_FILE
  ? `${process.env.PROMPT || 'Summarize the main changes described in this document.'}\n\n${fs.readFileSync(process.env.PROMPT_FILE, 'utf8').slice(0, Number(process.env.PROMPT_CHARS || 40000))}`
  : process.env.PROMPT || 'In two sentences, what is a payment channel?';

await cryptoWaitReady();
const pair = new Keyring({ type: 'sr25519', ss58Format: 42 }).addFromJson(JSON.parse(fs.readFileSync(process.env.KEYSTORE, 'utf8')));
pair.decodePkcs8(process.env.PASSWORD);
const api = await ApiPromise.create({ provider: new WsProvider(RPC), noInitWarn: true });

const token = (await (await fetch(BASE + '/')).text()).match(/TOKEN='([0-9a-f]+)'/)[1];
const call = async (path, body) => {
  const r = await fetch(BASE + path, { method: body ? 'POST' : 'GET', headers: { 'x-flop-chat': token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json();
  if (!r.ok) throw new Error(`${path}: ${j.error}`);
  return j;
};

console.log('connect', JSON.stringify(await call('/api/wallet/connect', { address: pair.address, name: 'test', source: 'fake-extension' })));
const before = await call('/api/state');
console.log('before', JSON.stringify({ kind: before.kind, flop: before.flop, voucher: before.voucher }));
const miners = (await call('/api/miners')).data.filter((m) => !(parseFloat(m.minEscrowFlop) > FLOP));
const m = miners[0];
console.log('miner', m.endpoint, m.model);

const signed = [];
const job = await call('/api/chat', { messages: [{ role: 'user', content: PROMPT }], miner: m.miner, endpoint: m.endpoint, model: m.model, flop: FLOP, maxTokens: 120 });
let out;
for (let i = 0; i < 400; i++) {
  await new Promise((r) => setTimeout(r, 1500));
  for (const req of (await call('/api/sign/pending')).requests) {
    let signature;
    if (req.kind === 'payload') signature = api.registry.createType('ExtrinsicPayload', req.payload, { version: req.payload.version }).sign(pair).signature;
    else signature = u8aToHex(pair.sign(u8aWrapBytes(hexToU8a(req.payload.data))));
    signed.push(req.kind === 'payload' ? `payload:${String(req.payload.method).slice(0, 10)}` : 'raw');
    await call('/api/sign/result', { id: req.id, signature });
  }
  out = await call('/api/job/' + job.id);
  if (out.done) break;
}
const after = await call('/api/state');
console.log('result', JSON.stringify({ stage: out.stage, stages: out.stages.map((s) => s.stage), signatures: signed, reply: (out.reply || '').slice(0, 200), result: out.result, error: out.error }));
console.log('after', JSON.stringify({ flop: after.flop, voucher: after.voucher }));
process.exit(out.stage === 'settled' ? 0 : 1);
