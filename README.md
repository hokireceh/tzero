# tzero-testnet

Tooling read-only + pembantu tulis yang di-gate untuk **Tzero Testnet**
(https://testnet.tzer0.fun/) — launchpad bonding-curve yang berjalan di
**Base Sepolia (chain 84532), bukan chain Zero**. Zero L1 adalah mainnet
nanti; alamat mainnet belum diterbitkan.

Rencana dan catatan endpoint lengkap: [`docs/endpoints.md`](docs/endpoints.md).
Aturan project: [`AGENTS.md`](AGENTS.md).

## Yang ada di sini

| Modul | Isi |
|---|---|
| `src/tzero/config.mjs` | Chain, RPC, explorer, alamat 7 kontrak, aturan points/kurva |
| `src/tzero/http.mjs` | `fetchWithRetry`: timeout, backoff + jitter, hormati 429/`Retry-After` |
| `src/tzero/api.mjs` | Client read-only 11 endpoint terverifikasi (home, stats, feed, missions, trades, candles, RPC proxy) |
| `src/tzero/points.mjs` | Points Season 0 read-only (stats, leaderboard, per alamat; data provisional) |
| `src/tzero/chain.mjs` | Baca on-chain via ethers (CREATION_FEE, VIRTUAL_NATIVE, quote, staking, metadata $T0) |
| `src/tzero/liftoff.mjs` | Monitor misi mendekati liftoff dari `/api/home` + `/api/feed` |
| `src/tzero/faucet.mjs` | Tautan faucet eksternal saja — tidak ada endpoint faucet |
| `src/tzero/signal.mjs` | Builder payload Points signal (validasi URL, template pesan personal_sign) |
| `src/tzero/upload.mjs` | Upload metadata/gambar (sebagian belum terverifikasi — lihat endpoints.md) |
| `src/tzero/writes.mjs` | Builder request transaksi + broadcast yang di-gate (`confirm: true` + signer dari user) |
| `src/telegram/notify.mjs` | Telegram Bot API `getMe` + `sendMessage` (token/chat_id dari user via env) |
| `src/tzero/env.mjs` | Pembaca `.env` minimal (tanpa dependensi, tidak pernah log value) |
| `src/tzero/autofuel.mjs` | Logika murni autofuel: validasi config, seleksi kandidat, min-out, cap harian |
| `scripts/create-wallet.mjs` | Buat wallet otomatisasi testnet ke `.env` (mode 600), idempotent, hanya cetak alamat |
| `scripts/create-wallets.mjs` | Buat wallet #2–#20 (total 20) — idempotent per slot, key ke `.env` (mode 600), daftar alamat ke `config/wallets.json` |
| `scripts/sweep.mjs` | Kumpulkan (sweep) saldo Base Sepolia semua wallet ke satu alamat — dry-run default; `--live` butuh `--to` |
| `scripts/gb-runner.mjs` | GB runner: `start` buat misi (butuh `--name --symbol --uri`), `tick` jalankan langkah jatuh tempo (backer/fill/sell) — dry-run default; live butuh `config/gb.json` enabled + `--live` |
| `scripts/watch-funding.mjs` | Pantau dana Sepolia baru di 20 wallet + auto-bridge ke Base Sepolia — dry-run default; `--live` butuh `config/funding.json` enabled |
| `config/funding.json` | Aturan auto-bridge: enabled, minNewFundsEth 0,05, gasReserveEth 0,001 |
| `scripts/monitor.mjs` | Monitor satu putaran: stateful, idempotent, alert Telegram opsional |
| `scripts/bridge-to-base.mjs` | Bridge Sepolia ETH → Base Sepolia via deposit langsung OptimismPortal (SELF: from == to == wallet) — dry-run default; `--live` butuh `--amount` + wallet terdanai Sepolia |
| `scripts/autofuel.mjs` | Runner autofuel — dry-run default; `--live` butuh config lengkap + wallet terdanai |
| `config/automation.json` | Parameter autofuel (default `enabled: false`, finansial `null` — hanya dari user) |
| `scripts/smoke.mjs` | Smoke test live read-only |
| `scripts/verify-chain.mjs` | Baca konstanta launchpad on-chain |
| `tests/tzero.test.mjs` | Unit test offline (`node --test`) |

Hook monitor: `~/hooks/scripts/tzero-liftoff.sh` (bash + curl + jq, polling
15 menit, wake hanya bila ada peristiwa liftoff baru) — lihat
`docs/endpoints.md` §6.9.

## Cara pakai

```bash
npm install
npm test          # unit test offline (14 test)
npm run smoke     # cek live read-only: /api/home, /api/points/stats, chainId, code kontrak
npm run verify-chain   # baca CREATION_FEE dkk. on-chain
npm run monitor   # satu putaran monitor (idempotent — tanpa perubahan = tanpa event)
npm run autofuel  # dry-run: cetak rencana, tidak broadcast
node scripts/create-wallet.mjs   # buat wallet otomatisasi (.env mode 600)
```

## Batasan yang disengaja

- **Read-only dulu.** Semua tulis on-chain menolak jalan tanpa
  `{confirm: true}` eksplisit + signer yang dipasok pemanggil. Tidak ada
  auto-sign, tidak ada broadcast diam-diam.
- **Tanpa secret di repo.** Token Telegram, private key, dan parameter
  finansial/trading hanya dari user lewat environment (lihat `.env.example`).
- **Endpoint belum terverifikasi tidak dipakai di jalur produksi.**
  Status tiap endpoint ada di `docs/endpoints.md` §1.2.
- **Faucet tidak diotomasi.** Hanya tautan ke faucet pihak ketiga.
- **Points bersifat provisional** dan signal points saat ini **tertutup**
  (`signal.open: false` — server menolak dengan `403 {"code":"closed"}`).
