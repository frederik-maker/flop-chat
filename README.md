# FLOP Chat

A chat app for FLOP Testnet that runs on your own computer. You talk to a miner you pick, from your own wallet, and every message settles on chain.

![FLOP Chat](docs/start.jpg)

It is an independent, open-source project. It is not made by FLOP Labs. Test FLOP has no value.

## What it does

- **Use the wallet you have.** Connect a browser wallet (Talisman, SubWallet, Polkadot.js), import a keystore file from the FLOP CLI or a Polkadot wallet, restore a recovery phrase, or create a new wallet. You can keep several and switch between them.
- **Keys stay with you.** A browser wallet signs inside the extension: one approval for each message. A local wallet is an encrypted keystore file in `~/.flop-chat/wallets`; its password is held in memory while the app runs and is written nowhere. The app listens on `127.0.0.1` only.
- **Direct to a miner.** Each message is one direct session with the miner you chose. No gateway and no API key.
- **Shows the money.** While a message is in flight you see the four steps: channel opening, miner acknowledging, answer verified, settled. Afterwards each answer carries its receipt: FLOP spent, voucher added, compute served, and the channel on the explorer.
- **Voucher counter.** The agent voucher your wallet holds is read from the chain and shown at the top. It grows by the escrow of every settled message.
- **Faucet that keeps the same claim.** The Testnet faucet is throttled and mostly answers "busy". The app retries one claim with the same nonce every 20 seconds, which is what the faucet asks for, until it lands.
- **Any miner index.** Miners are loaded from an offer index. The default is `https://flop.tensormesh.app`; any index that serves `/api/miners` works.

## Run it

You need Node.js 22 or newer.

```bash
git clone https://github.com/frederik-maker/flop-chat
cd flop-chat
npm install
npm start
```

Open `http://127.0.0.1:8788`. Connect a wallet, press **Get test FLOP** if it is empty, and send a message once the grant has arrived.

![Connect a wallet](docs/connect.jpg)

## What a message costs

A cooperative close pays the miner the whole escrow, so the escrow is the price of the message. Your agent voucher grows by the same amount. A new wallet gets 1 FLOP from the faucet; after that grant has paid for one settled message, the faucet refills 10 FLOP in each rolling 24 hours.

- With the 1 FLOP first grant, send one message at 0.95.
- With a 10 FLOP refill, one message at 9.5 earns the same voucher as ten at 0.95 and pays one channel fee.

The first reply takes one to two minutes, because a channel has to open and settle on a chain that is still being tuned. The answer appears as soon as it is verified; settlement finishes after it.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `FLOP_CHAT_PORT` | `8788` | Local port |
| `FLOP_CHAT_HOME` | `~/.flop-chat` | Where wallets and the pending faucet claim are kept |
| `FLOP_CHAT_KEYSTORE` | `~/.flop-chat/wallet.json` | An extra keystore file to list |
| `FLOP_RPC` | `wss://testnet.flop.network` | Chain endpoint |
| `FLOP_INDEXER_URL` | `https://flop.tensormesh.app` | Default miner index |
| `FLOP_CHAT_SYSTEM` | a short neutral instruction | System message sent with each turn |

## How it works

`server.mjs` is one file with no framework. It uses FLOP's public SDK (`@flop-labs/sdk`):

- `runDirectSession` with a structured chat turn (`flop.chat-turn.v2`), force-opened against the named miner, 1200 second channel.
- `claimTestnetAgentFunds` for the faucet, always with the saved nonce.
- Voucher balances from `assets.account`, with the instrument taken from `retainedBootstrap.configuration`.

- A browser wallet is passed to the SDK as an external signer. The server holds each signing request, the page hands it to the extension, and the signed result goes back. A direct session needs one wallet signature, for opening the channel; the per-message keys are made for the session.

`test/fake-extension.mjs` exercises that path without a browser: it answers the signing requests the way an extension would and sends one real message.

`public/index.html` is the whole interface, with no build step and nothing loaded from other sites.

## Limits

- One message is one channel. A conversation is sent as history with each message.
- One message at a time. An answer can run to about 1,200 tokens, because a turn has 60 seconds on Testnet, and the model's reasoning is kept and shown folded above it.
- If a message fails after its channel opened, the escrow returns when the channel expires. The error shows the channel ID.
- Answers come from the open-weight models miners serve on Testnet, today mostly Qwen3-8B and Qwen3-14B.

## License

MIT
