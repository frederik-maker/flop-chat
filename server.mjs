#!/usr/bin/env node
// flop-chat: a local chat app for FLOP Testnet.
//
// It runs on your own machine and binds to 127.0.0.1 only. Your wallet is either an encrypted keystore file on your disk
// (the password is held in memory while the app runs and is never written anywhere) or a browser extension wallet,
// whose key never leaves the extension. Every message is one direct
// session with the miner you picked: the channel opens on chain, the miner answers, the answer is verified, and the
// session settles. The app shows each of those steps and what the message cost and minted.
//
// Independent project. Not FLOP Labs. Test FLOP has no value.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady, mnemonicGenerate, mnemonicValidate, decodeAddress, encodeAddress } from '@polkadot/util-crypto';
import { u8aToHex, stringToHex } from '@polkadot/util';
import * as sdk from '@flop-labs/sdk';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.FLOP_CHAT_PORT || 8788);
const HOST = '127.0.0.1';
const RPC = process.env.FLOP_RPC || 'wss://testnet.flop.network';
const GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
const HOME = process.env.FLOP_CHAT_HOME || path.join(os.homedir(), '.flop-chat');
const WALLET_FILE = process.env.FLOP_CHAT_KEYSTORE || path.join(HOME, 'wallet.json');
const WALLET_DIR = path.join(HOME, 'wallets');
const CLAIM_FILE = path.join(HOME, 'claim.json');
const DEFAULT_INDEX = process.env.FLOP_INDEXER_URL || 'https://flop.tensormesh.app';
const TOKEN = crypto.randomBytes(24).toString('hex');   // the page sends it back on every write; other sites cannot read it
const UNIT = 10n ** 18n;

const flop = (raw) => Number(BigInt(raw) / 10n ** 12n) / 1e6;
const toRaw = (n) => BigInt(Math.round(Number(n) * 1e6)) * 10n ** 12n;
const hex = (v) => (v === null || v === undefined ? null : typeof v === 'string' ? v : u8aToHex(v));
const SYSTEM = process.env.FLOP_CHAT_SYSTEM || 'You are a helpful, thorough assistant. Answer the question that was asked, in plain language, with the detail a careful reader needs.';

let api = null;
let apiPromise = null;
let wallet = null;            // { kind: 'local', pair, address, name } or { kind: 'browser', address, name, source }
let instruments = null;       // [agent, minerBlockReward, minerInference]
const jobs = new Map();
let claim = { running: false, tries: 0, last: null, nonce: null, startedAt: null };

async function chain() {
  if (api?.isConnected) return api;
  if (!apiPromise) {
    apiPromise = sdk.connectFlopApi(RPC, undefined, { expectedGenesisHash: GENESIS }).then((a) => { api = a; apiPromise = null; return a; }, (e) => { apiPromise = null; throw e; });
  }
  return apiPromise;
}

async function voucherInstruments(a) {
  if (instruments) return instruments;
  try { instruments = (await a.query.retainedBootstrap.configuration()).toJSON().deployment.instruments; } catch { instruments = []; }
  return instruments;
}

async function balances() {
  if (!wallet) return { flop: null, voucher: null };
  const a = await chain();
  const acc = await a.query.system.account(wallet.address);
  let voucher = 0;
  const ins = await voucherInstruments(a);
  if (ins[0]) { try { const v = await a.query.assets.account(ins[0], wallet.address); voucher = v.isSome ? flop(v.unwrap().balance.toBigInt()) : 0; } catch { /* asset pallet shape changed: leave 0 */ } }
  return { flop: flop(acc.data.free.toBigInt()), voucher };
}

const ss58 = (addr) => encodeAddress(decodeAddress(addr), 42);
const keyring = () => new Keyring({ type: 'sr25519', ss58Format: 42 });

function loadPair(json, password) {
  const pair = keyring().addFromJson(json);
  pair.decodePkcs8(password);
  return pair;
}

// Saved wallets are encrypted keystore files, one per address, in ~/.flop-chat/wallets (plus the older single wallet.json).
function savedWallets() {
  const files = [];
  if (fs.existsSync(WALLET_FILE)) files.push(WALLET_FILE);
  try { for (const f of fs.readdirSync(WALLET_DIR)) if (f.endsWith('.json')) files.push(path.join(WALLET_DIR, f)); } catch { /* none yet */ }
  const out = [];
  for (const file of files) {
    try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); const address = ss58(j.address); if (!out.some((w) => w.address === address)) out.push({ address, name: j.meta?.name || 'Wallet', file }); } catch { /* not a keystore */ }
  }
  return out;
}
function saveKeystore(pair, password) {
  fs.mkdirSync(WALLET_DIR, { recursive: true, mode: 0o700 });
  const file = path.join(WALLET_DIR, `${pair.address}.json`);
  fs.writeFileSync(file, JSON.stringify(pair.toJson(password)), { mode: 0o600 });
  return file;
}
function needPassword(password) { if (typeof password !== 'string' || password.length < 8) throw new Error('Choose a password of at least 8 characters.'); }
function use(next) { if (wallet?.address !== next.address) claim.running = false; wallet = next; return { address: wallet.address, kind: wallet.kind }; }

function createWallet(password, name) {
  needPassword(password);
  const phrase = mnemonicGenerate(12);
  const pair = keyring().addFromUri(phrase, { name: String(name || 'FLOP Chat wallet').slice(0, 40) });
  saveKeystore(pair, password);
  return { ...use({ kind: 'local', pair, address: pair.address, name: pair.meta.name }), phrase };
}
// A keystore exported by the FLOP CLI, Polkadot.js, Talisman or SubWallet: the encrypted JSON and its own password.
function importKeystore(json, password) {
  let j; try { j = typeof json === 'string' ? JSON.parse(json) : json; } catch { throw new Error('That file is not a keystore. It should be a .json file.'); }
  if (!j || !j.encoded || !j.address) throw new Error('That file is not a keystore. It needs an address and an encoded key.');
  let pair; try { pair = loadPair(j, password); } catch { throw new Error('That password does not open this keystore.'); }
  if (!j.meta?.name) pair.setMeta({ name: 'Imported wallet' });
  saveKeystore(pair, password);
  return use({ kind: 'local', pair, address: pair.address, name: pair.meta.name });
}
function importPhrase(phrase, password, name) {
  needPassword(password);
  const p = String(phrase || '').trim().replace(/\s+/g, ' ');
  const seed = /^0x[0-9a-fA-F]{64}$/.test(p);
  if (!seed && !mnemonicValidate(p)) throw new Error('That is not a valid recovery phrase. It should be 12 or 24 words.');
  const pair = keyring().addFromUri(p, { name: String(name || 'Imported wallet').slice(0, 40) });
  saveKeystore(pair, password);
  return use({ kind: 'local', pair, address: pair.address, name: pair.meta.name });
}
function openWallet(address, password, file) {
  let f;
  if (file && String(file).trim()) f = String(file).trim().replace(/^~(?=\/)/, os.homedir());
  else { const all = savedWallets(); f = (address ? all.find((w) => w.address === ss58(address)) : all[0])?.file; }
  if (!f || !fs.existsSync(f)) throw new Error('No saved wallet with that address.');
  let pair; try { pair = loadPair(JSON.parse(fs.readFileSync(f, 'utf8')), password); } catch { throw new Error('That password does not open this wallet.'); }
  return use({ kind: 'local', pair, address: pair.address, name: pair.meta?.name || 'Wallet' });
}

// ---- browser wallets (Talisman, SubWallet, Polkadot.js) ------------------------------------------------------------------
// The key stays in the extension. When the chain needs a signature, the request waits here, the page hands it to the
// extension, and the signed result comes back. Nothing is signed without the owner approving it in the extension.
const signs = new Map();
let signSeq = 0;
function askBrowser(kind, payload) {
  return new Promise((resolve, reject) => {
    const id = ++signSeq;
    const timer = setTimeout(() => { signs.delete(id); reject(new Error('The wallet did not sign within 3 minutes.')); }, 180000);
    signs.set(id, { id, kind, payload, resolve, reject, timer });
  });
}
const browserSigner = { signPayload: (p) => askBrowser('payload', p), signRaw: (r) => askBrowser('raw', r) };
function connectBrowserWallet(address, name, source) {
  return use({ kind: 'browser', address: ss58(address), name: String(name || 'Browser wallet').slice(0, 40), source: String(source || 'extension').slice(0, 30) });
}
function txSigner() { return wallet.kind === 'local' ? wallet.pair : { address: wallet.address, signer: browserSigner }; }
async function signText(bytes) {
  if (wallet.kind === 'local') return u8aToHex(wallet.pair.sign(bytes));
  return (await askBrowser('raw', { address: wallet.address, data: typeof bytes === 'string' ? stringToHex(bytes) : u8aToHex(bytes), type: 'bytes' })).signature;
}

// ---- faucet: one claim, retried with the SAME nonce, never faster than once every 20 s ---------------------------------
function readClaim() { try { const j = JSON.parse(fs.readFileSync(CLAIM_FILE, 'utf8')); return j.address === wallet?.address ? j : null; } catch { return null; } }
function writeClaim(nonce) { fs.mkdirSync(HOME, { recursive: true, mode: 0o700 }); fs.writeFileSync(CLAIM_FILE, JSON.stringify({ address: wallet.address, nonce }), { mode: 0o600 }); }
function clearClaim() { try { fs.unlinkSync(CLAIM_FILE); } catch { /* nothing pending */ } }

async function claimLoop() {
  if (claim.running || !wallet) return;
  claim = { running: true, tries: 0, last: null, nonce: readClaim()?.nonce || String(Date.now()), startedAt: Date.now() };
  writeClaim(claim.nonce);
  const me = wallet.address;
  try {
    while (claim.running && wallet?.address === me && claim.tries < 90) {
      claim.tries++;
      let r;
      try { r = await sdk.claimTestnetAgentFunds(me, { sign: (m) => signText(m), nonce: claim.nonce, timeout: 45000 }); }
      catch (e) { r = { success: false, outcome: 'unavailable', error: String(e?.message ?? e).slice(0, 200) }; }
      claim.last = { at: Date.now(), outcome: r.outcome || (r.success ? 'accepted' : 'unknown'), amount: r.amount, reason: r.reason, error: r.error, status: r.status, txHash: r.txHash, nextEligibleAt: r.nextEligibleAt };
      if (r.success) { clearClaim(); break; }
      // a definite refusal ends this claim; "busy", timeouts and unknown outcomes are retried with the same nonce
      if (r.outcome === 'refused' && !/busy/i.test(`${r.reason} ${r.error}`)) { clearClaim(); break; }
      await new Promise((res) => setTimeout(res, Math.max(20000, (r.retryAfterSeconds || 0) * 1000)));
    }
  } finally { claim.running = false; }
}

// ---- one message = one direct session -----------------------------------------------------------------------------------
function newJob() {
  const id = crypto.randomBytes(8).toString('hex');
  const job = { id, startedAt: Date.now(), stage: 'starting', stages: [{ stage: 'starting', at: Date.now() }], reply: null, channelId: null, result: null, error: null, done: false };
  jobs.set(id, job);
  if (jobs.size > 60) jobs.delete(jobs.keys().next().value);
  return job;
}
function step(job, stage) { if (job.stage !== stage) { job.stage = stage; job.stages.push({ stage, at: Date.now() }); } }

async function runMessage(job, body) {
  try {
    if (!wallet) throw new Error('open your wallet first');
    const a = await chain();
    const messages = (body.messages || []).filter((m) => m && typeof m.content === 'string' && ['system', 'user', 'assistant'].includes(m.role)).slice(-24);
    if (!messages.length || messages[messages.length - 1].role !== 'user') throw new Error('nothing to send');
    const escrow = Number(body.flop);
    if (!(escrow > 0)) throw new Error('set the FLOP for this message');
    const free = flop((await a.query.system.account(wallet.address)).data.free.toBigInt());
    if (free < escrow + 0.03) throw new Error(`this message needs ${escrow} FLOP plus a small fee; the wallet holds ${free.toFixed(3)}`);
    step(job, 'opening');
    const res = await sdk.runDirectSession({
      api: a, signer: txSigner(), miner: body.miner, endpoint: body.endpoint, model: body.model,
      // A structured chat turn (v2): the miner's backend applies the model's chat template. The plain v1 turn is a raw
      // text completion, which reads like a web page being continued.
      chat: { version: 'flop.chat-turn.v2', model: body.model, messages: [{ role: 'system', content: SYSTEM }, ...messages] },
      maxTokens: Math.min(Math.max(Number(body.maxTokens) || 1200, 16), 2400), maxDurationSeconds: 1200,
      maxFlop: toRaw(escrow), via: 'force', indexerUrl: body.index || DEFAULT_INDEX,
      onPrepared: async (intent) => { job.channelId = hex(intent.channelId); step(job, 'waiting-for-miner'); },
      onVerified: async (receipt) => {
        // show the answer as soon as it is verified, before settlement: a v2 turn's output is the assistant message as JSON
        try { const t = new TextDecoder().decode(receipt.output); const j = JSON.parse(t.slice(t.indexOf('{'))); const c = j?.content ?? j?.message?.content ?? j?.choices?.[0]?.message?.content; if (typeof c === 'string' && c.trim()) job.reply = c; } catch { /* shown from the final result instead */ }
        job.turn = { gn: receipt.gN?.toString?.(), completionTokens: receipt.completionTokens?.toString?.(), promptTokens: receipt.promptTokens?.toString?.(), finishReason: receipt.finishReason };
        step(job, 'settling');
      },
    });
    const s = res.settlement || {};
    job.reply = res.reply ?? job.reply;
    job.result = {
      channelId: hex(res.channelId) || job.channelId, miner: res.miner, settleTx: res.settleTx || s.txHash || null,
      spent: escrow, minerPaid: s.minerPaid !== undefined ? flop(s.minerPaid) : null, gn: (s.aggregateGn ?? res.receipts?.[0]?.gN)?.toString?.() ?? job.turn?.gn ?? null,
      cooperative: s.cooperative ?? null, completionTokens: job.turn?.completionTokens ?? null, seconds: Math.round((Date.now() - job.startedAt) / 1000),
    };
    step(job, 'settled');
  } catch (e) {
    const d = (() => { try { return sdk.getDirectSessionDiagnostics?.(e); } catch { return undefined; } })();
    job.error = { message: String(e?.message ?? e).slice(0, 400), channelId: hex(e?.channelId) || job.channelId || null, diagnostics: d ? JSON.stringify(d).slice(0, 600) : null };
    step(job, 'failed');
  } finally { job.done = true; job.finishedAt = Date.now(); }
}

// ---- http ---------------------------------------------------------------------------------------------------------------
function send(res, code, obj) { const b = Buffer.from(JSON.stringify(obj)); res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': b.length, 'Cache-Control': 'no-store' }); res.end(b); }
async function readBody(req) { const chunks = []; let n = 0; for await (const c of req) { n += c.length; if (n > 400000) throw new Error('request too large'); chunks.push(c); } return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; }

const page = () => fs.readFileSync(path.join(HERE, 'public', 'index.html'), 'utf8').replace('__TOKEN__', TOKEN).replace('__DEFAULT_INDEX__', DEFAULT_INDEX);

const server = http.createServer(async (req, res) => {
  try {
    const host = String(req.headers.host || '');
    if (host !== `${HOST}:${PORT}` && host !== `localhost:${PORT}`) return send(res, 403, { error: 'open this app at http://127.0.0.1:' + PORT });
    const u = new URL(req.url, 'http://x');
    if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html')) {
      const b = Buffer.from(page());
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': b.length, 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'" });
      return res.end(b);
    }
    if (!u.pathname.startsWith('/api/')) return send(res, 404, { error: 'not found' });
    if (req.headers['x-flop-chat'] !== TOKEN) return send(res, 403, { error: 'reload the page' });

    if (req.method === 'GET' && u.pathname === '/api/state') {
      let b = { flop: null, voucher: null }, head = null, err = null;
      try { b = await balances(); head = (await (await chain()).rpc.chain.getHeader()).number.toNumber(); } catch (e) { err = String(e?.message ?? e).slice(0, 160); }
      return send(res, 200, { address: wallet?.address || null, kind: wallet?.kind || null, name: wallet?.name || null, source: wallet?.source || null, wallets: savedWallets().map((w) => ({ address: w.address, name: w.name })), home: HOME, ...b, head, rpc: RPC, chainError: err, defaultIndex: DEFAULT_INDEX,
        claim: { running: claim.running, tries: claim.tries, last: claim.last, startedAt: claim.startedAt } });
    }
    if (req.method === 'GET' && u.pathname === '/api/miners') {
      const idx = (u.searchParams.get('index') || DEFAULT_INDEX).replace(/\/$/, '');
      if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(idx)) return send(res, 400, { error: 'the index must be an https origin' });
      const r = await fetch(idx + '/api/miners', { signal: AbortSignal.timeout(20000) });
      if (!r.ok) return send(res, 502, { error: `the index answered ${r.status}` });
      const j = await r.json();
      const rows = Array.isArray(j.data) ? j.data : (Array.isArray(j.miners) ? j.miners : []);
      return send(res, 200, { index: idx, readyCount: j.readyCount ?? j.count ?? rows.length, data: rows.slice(0, 200).map((m) => ({ miner: m.miner, endpoint: m.endpoint, model: m.model, minEscrowFlop: m.minEscrowFlop ?? m.min_escrow_flop ?? null })) });
    }
    if (req.method === 'GET' && u.pathname.startsWith('/api/job/')) {
      const job = jobs.get(u.pathname.slice(9));
      return job ? send(res, 200, { ...job, awaitingSignature: signs.size > 0 }) : send(res, 404, { error: 'unknown message' });
    }
    if (req.method === 'GET' && u.pathname === '/api/sign/pending') return send(res, 200, { requests: [...signs.values()].map((r) => ({ id: r.id, kind: r.kind, payload: r.payload })) });
    if (req.method === 'GET' && u.pathname === '/api/wallet/export') {
      if (wallet?.kind !== 'local') return send(res, 400, { error: 'Only a wallet saved on this computer can be backed up here.' });
      const w = savedWallets().find((x) => x.address === wallet.address);
      if (!w) return send(res, 404, { error: 'This wallet was opened from another file.' });
      return send(res, 200, { filename: `flop-wallet-${wallet.address.slice(0, 8)}.json`, keystore: JSON.parse(fs.readFileSync(w.file, 'utf8')) });
    }
    if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' });
    const body = await readBody(req);
    await cryptoWaitReady();
    if (u.pathname === '/api/wallet/create') return send(res, 200, createWallet(body.password, body.name));
    if (u.pathname === '/api/wallet/import-keystore') return send(res, 200, importKeystore(body.keystore, body.password));
    if (u.pathname === '/api/wallet/import-phrase') return send(res, 200, importPhrase(body.phrase, body.password, body.name));
    if (u.pathname === '/api/wallet/open') return send(res, 200, openWallet(body.address, body.password, body.file));
    if (u.pathname === '/api/wallet/connect') return send(res, 200, connectBrowserWallet(body.address, body.name, body.source));
    if (u.pathname === '/api/wallet/lock') { wallet = null; claim.running = false; for (const r of signs.values()) { clearTimeout(r.timer); r.reject(new Error('The wallet was disconnected.')); } signs.clear(); return send(res, 200, { ok: true }); }
    if (u.pathname === '/api/sign/result') {
      const r = signs.get(Number(body.id));
      if (!r) return send(res, 404, { error: 'That signing request has expired.' });
      signs.delete(r.id); clearTimeout(r.timer);
      if (body.error || !body.signature) r.reject(new Error(String(body.error || 'The wallet did not sign.').slice(0, 200)));
      else r.resolve({ id: r.id, signature: body.signature, ...(body.signedTransaction ? { signedTransaction: body.signedTransaction } : {}) });
      return send(res, 200, { ok: true });
    }
    if (u.pathname === '/api/claim/start') { if (!wallet) return send(res, 400, { error: 'open your wallet first' }); claimLoop(); return send(res, 200, { ok: true }); }
    if (u.pathname === '/api/claim/stop') { claim.running = false; return send(res, 200, { ok: true }); }
    if (u.pathname === '/api/chat') {
      if (!wallet) return send(res, 400, { error: 'open your wallet first' });
      if ([...jobs.values()].some((j) => !j.done)) return send(res, 409, { error: 'a message is still in flight; one channel at a time' });
      if (!body.miner || !/^https:\/\//.test(body.endpoint || '') || !body.model) return send(res, 400, { error: 'pick a miner first' });
      const job = newJob();
      runMessage(job, body);
      return send(res, 200, { id: job.id });
    }
    return send(res, 404, { error: 'not found' });
  } catch (e) {
    send(res, 400, { error: String(e?.message ?? e).slice(0, 300) });
  }
});

await cryptoWaitReady();
server.listen(PORT, HOST, () => {
  console.log(`flop-chat is running. Open http://${HOST}:${PORT}`);
  console.log(`wallets: ${WALLET_DIR}`);
  console.log(`chain: ${RPC}   default miner index: ${DEFAULT_INDEX}`);
});
process.on('unhandledRejection', (e) => console.error('unhandled:', String(e?.message ?? e).slice(0, 200)));
