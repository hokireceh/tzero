# Tzero Testnet — Rencana Discovery & Endpoint

> **Status: RENCANA DISETUJUI & DIEKSEKUSI (fase read-only) — 2026-11-11.**
> Eksekusi mengikuti urutan §5: baca dulu, tulis hanya ber-gate. Tidak ada
> transaksi on-chain yang dikirim, tidak ada sign-in, tidak ada klaim faucet.
> Hasil eksekusi ada di **§6** di bawah (menimpa status lama di §1–§4 bila
> berbeda). Yang masih menunggu input user: parameter transaksi apa pun
> (launch/buy/sell/stake/signal) dan token + chat_id Telegram.

## 0. Catatan root project & AGENTS.md

- **Root project tugas ini:** `~/workspace/tzero-testnet/` — dibuat khusus untuk tugas
  ini karena **tidak ada project Tzero yang sudah ada** di workspace (pencarian
  `find` di seluruh home hanya menemukan `~/AGENTS.md` dan `~/docs/` sistem).
- **`AGENTS.md` di root project: BELUM ADA** (tidak dibuat di fase ini, sesuai
  aturan tugas). Yang ada hanya `~/AGENTS.md` di home — itu template umum
  Muse, isinya tidak ada aturan khusus project. Jadi tidak ada konvensi
  project yang perlu diikuti selain aturan tugas ini sendiri.
- **Lokasi file ini:** `~/workspace/tzero-testnet/docs/endpoints.md`.
  Temuan disimpan di file project ini, BUKAN di memory/skill global.
- **Bukti mentah discovery** (HTML, 27 chunk JS, 6 halaman docs, 12 respons API):
  `/tmp/tzero-discovery/` (scratch; kutipan kunci disalin inline di dokumen ini).

## Koreksi kunci — baca dulu sebelum merencanakan apa pun

**Testnet Tzero berjalan di Base Sepolia (chain 84532), BUKAN di chain Zero.**
Tiga bukti independen yang cocok satu sama lain:

1. Config bundle frontend (`NEXT_PUBLIC_CHAIN_ID:"84532"`,
   `NEXT_PUBLIC_CHAIN_NAME:"Base Sepolia"`, explorer `sepolia.basescan.org`,
   `NEXT_PUBLIC_WALLET_RPC_URL:"https://sepolia.base.org"`).
2. Docs resmi app `/docs/contracts`: "Base Sepolia (chain 84532) — all verified
   on Basescan", dan "Zero mainnet addresses will be published at launch".
3. `POST /api/rpc` dengan `eth_chainId` mengembalikan `0x14a34` (= 84532).

Jadi Zero L1 adalah mainnet nanti; testnet memakai Base Sepolia sebagai stand-in.
**Jangan samakan testnet ini dengan chain Zero, dan jangan pakai data chain dari
proyek lain bernama mirip** (mis. Zerion ZERO Network chain 543210 — itu L2
milik Zerion, bukan LayerZero Zero).

## Hierarki sumber yang dipakai

1. (a) Docs resmi — tidak ditemukan untuk Tzero (lihat §4).
2. (b) Spec publik — LayerZero Scan API (docs resmi, bukan Tzero) dan
   Telegram Bot API 10.4 (docs resmi) terverifikasi; tidak ada OpenAPI/SDK/
   repo GitHub Tzero.
3. (c) Analisa empiris — fetch HTML + 27 chunk JS frontend resmi
   `https://testnet.tzer0.fun/` (Next.js/Turbopack di Vercel, wagmi 3.7.7 +
   viem, WalletConnect, React Query), 6 halaman `/docs/*`, dan 12 request uji
   read-only (spasi 1–2 detik, semua HTTP 200, tanpa 429).
4. (d) Sudut lain — pencarian web (7 pendekatan), halaman lain di app
   (`/launch`, `/t0`, `/points`, `/docs`, `/creator`), `robots.txt` /
   `sitemap.xml` / manifest / `.well-known/` (semua 404), observasi live
   browser homepage (data berubah antar pengamatan: Liftoffs 2.175 → 2.177,
   membuktikan polling data live).

---

## 1. Ringkasan temuan discovery

### 1.1 Konfigurasi chain & kontrak (Base Sepolia, chain 84532)

| Item | Nilai | Bukti |
|---|---|---|
| Chain | Base Sepolia, chain ID 84532, native ETH 18 desimal | Bundle config + `eth_chainId` → `0x14a34` |
| RPC (wallet) | `https://sepolia.base.org` | Bundle config `NEXT_PUBLIC_WALLET_RPC_URL` |
| RPC (wagmi transport) | `/api/rpc` (proxy JSON-RPC milik app; fallback bila env RPC kosong) | Bundle config |
| Explorer | `https://sepolia.basescan.org` | Bundle config + docs `/docs/contracts` |
| Launchpad | `0xbce48917C41BB45Ad15f859E4Bf0e4EEa74bAd5c` | Bundle + docs `/docs/contracts` (cocok) |
| TzeroSwap factory | `0xf9CE1F9D20d5d42515b27fE2A5380B89A0Be927E` | Bundle + docs |
| TzeroSwap router | `0x21BbD201c69d0091707d0367D3AD6875cEc150e1` | Bundle + docs |
| Fee splitter | `0x1C69a90c69fdb2F2E459fCA23cA6B22ACD707B3b` | Bundle + docs |
| $T0 staking | `0x221De22612E65093Fc43164dae84fa6Bd79E6239` | Bundle + docs |
| $T0 (Mission 000) | `0x15522727F10Ea666Ebb4fD4c23B394580F10FED4` | Bundle + docs |
| WETH | `0x4200000000000000000000000000000000000006` | Bundle |
| Faucet | **Bukan endpoint.** Hanya tautan eksternal: Coinbase CDP faucet, Superchain/Optimism console faucet, Alchemy Base Sepolia faucet. Salah satu faucet tercatat butuh 0,001 ETH di mainnet. | Bundle (tautan) |

> **Catatan skrip (2026-11-16):** skrip automasi Chi (sniper, GB, grid, funding) memakai `RPC_URL` dari `src/tzero/config.mjs` — urutan `TZERO_RPC_URL` (env) > `.env` > `https://sepolia.base.org`. Sejak 2026-11-16 malam, `.env` berisi endpoint Alchemy milik user (kunci hanya di `.env`, tidak dicatat di sini) karena `sepolia.base.org` flapped (503 / -32004, sniper buta ~30 mnt 22:00 WIB). Terverifikasi: `eth_chainId` → `0x14a34`, `eth_blockNumber` jalan. Batas Alchemy Free tier: `eth_getLogs` maks 10 blok (400 bila lebih) — `src/tzero/chain.mjs` `getLogsSafe` membelah range otomatis + pacing 120 mdtk + ingat cap per proses; `withRetry` di sniper/gb-runner/sweep/watch-funding kini mengenali 429 Alchemy (kode 429 / 'compute units'). Terverifikasi ~22:30 WIB: backfill 600 blok OK (~11 dtk), 0 token baru (cross-check via sepolia.base.org juga 0 — chain memang sepi). Backlog stall ~22:47 WIB: watermark discovery macet di 59599224 (backlog 11.580 blok) dari jendela gagal 400 — scan 22:34 makan 533 dtk; fix `scripts/sniper.mjs`: backlog >600 blok di-fast-forward ke head−600 (token >20 mnt bukan kandidat) + `onChainTradesFor` di-cap 600 blok; terverifikasi watermark 59613189, backlog ~263 blok. Switch ke Infura ~23:20 WIB (user kirim URL): `TZERO_RPC_URL` di `.env` kini menunjuk Infura — teruji `eth_getLogs` range 5.000 blok OK (Alchemy cuma 10), chainId 0x14a34, backfill 600 blok ~8 dtk. Alchemy tetap fallback manual (ganti `.env` bila Infura kena limit harian 100 ribu request).

### 1.2 Endpoint API Tzero — base `https://testnet.tzer0.fun`

Semua GET memakai `fetch(url, {cache:"no-store"})`; gagal → throw
`"<url> answered <status>"`. Semua GET publik, **tanpa header auth**.
Refetch React Query: feed 15 dtk, home 20 dtk, stats 30 dtk.

| # | Method + path | Keyakinan | Bukti & contoh response |
|---|---|---|---|
| 1 | `GET /api/home` | **Terverifikasi** | 200, 6.088 B. `{stats, king, closest[5], top[4], total}`. Contoh stats nyata: `missionsLaunched: 6203, liveMissions: 4026, liftoffs: 2177, volume24h: "2819.906179823433777199", creatorFeesPaid: "37.36…", stakerFeesPaid: "20.68…"`. Cocok dengan observasi live browser (angka yang sama, lalu berubah). |
| 2 | `GET /api/stats` | **Terverifikasi** | 200, 181 B. Objek stats yang sama dengan `/api/home.stats`. |
| 3 | `GET /api/feed` | **Terverifikasi** | 200, 16.059 B. `{items[40]}`: trade/liftoff `{key, kind: buy\|sell\|liftoff, missionId, token, symbol, actor, nativeAmount, timestamp, txHash}`. |
| 4 | `GET /api/missions/{token}` | **Terverifikasi** | 200 ($T0: 255 KB). `{mission, trades, topHolders, reserves}`. Mission berisi `id, token, name, symbol, uri, image, creator, createdAt, progressBps/Percent, price, mcap, volume24h, trades, graduated, graduatedAt, pair, liquidity, change24hBps, holders, trades24h, lastTradeAt, sparkline[], curveRaw`. 404 → `"Mission not found"`. `?fresh=<ms>` dipakai klien sebagai cache-buster setelah mutasi. |
| 5 | `GET /api/missions/{token}/trades?limit=&before=` | **Terverifikasi** | 200. `{trades:[{txHash, block, logIndex, timestamp, trader, side, nativeAmount, tokenAmount, priceNative}], total, nextBefore:"<block>:<logIndex>"}`. Paginasi cursor `nextBefore`. |
| 6 | `GET /api/missions/{token}/candles?interval=` | **Terverifikasi** | 200 (interval=1h). `{interval:3600, candles:[{time, open, high, low, close}]}` (175 candle). **Eksekusi 2026-11-11: semua interval terverifikasi** — 1m (1000 candle, terpotong di 1000), 5m (1000), 15m (655), 4h (45); detik: 60/300/900/14400. Interval di bundle: 1m, 5m, 15m, 1h, 4h. |
| 7 | `GET /api/points/stats` | **Terverifikasi** | 200. `{"status":"ready","season":0,"wallets":4950,"eligibleWallets":2676,"totalPoints":4257882.96,"threshold":500,"asOf":1794344477,"attributionPending":0,"signal":{"open":false,"announceUrl":null}}`. |
| 8 | `GET /api/points/leaderboard?limit=&cursor=` | **Terverifikasi** | 200 (limit=5). `{status:"ready", rows:[{address, total, fuel, crew, liftoff, staking, signal, pendingFuel, pendingSignal, eligible, rank}], total, nextCursor, asOf}`. |
| 9 | `GET /api/points/{address}` | **Terverifikasi** | 200 (alamat rank 1). `{status, address, season:0, provisional:true, asOf, threshold, rankedWallets, attributionPending, total, fuel, crew, liftoff, staking, signal, pendingFuel, pendingSignal, eligible, rank, actions:[{kind, txHash, token, symbol, ts, eth, points, status, cancelledEth, cappedEth}]}`. Klien me-lowercase-kan alamat. **Points bersifat provisional** (`provisional:true`). |
| 10 | `GET /api/metadata-upload` | **Terverifikasi** | 200 → `{"enabled":true}` (feature flag; GET ini hanya cek flag). |
| 11 | `POST /api/rpc` | **Terverifikasi** | 200. Proxy JSON-RPC tanpa auth. Request: `{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}` → `{"jsonrpc":"2.0","result":"0x14a34","id":1}`. `eth_blockNumber` → `0x3678237`. Dipakai wagmi sebagai transport default. |
| 12 | `POST /api/points/signal` | **Terverifikasi sebagian** | Body JSON `{address, tweetUrl, follow, issuedAt, nonce, signature}`. **Eksekusi 2026-11-11 (probe 1×, body tidak lengkap, tanpa signature): HTTP 403 `{"error":"Signal opens with the announcement.","code":"closed"}`** — endpoint ada tapi gate tertutup, konsisten dengan `signal.open: false`. Validasi body/signature dan jalur sukses tetap belum terverifikasi; tidak bisa diuji sampai pengumuman pembukaan signal. Detail alur di §2.4. |
| 13 | `POST /api/metadata-upload` | **Terverifikasi** | Header `content-type: application/json`; body `{name, symbol, image, description, website, x, telegram}`; sukses → `{url}`; gagal → `{error}`. **Eksekusi 2026-11-11 (probe 1×, body dummy): HTTP 400 `{"error":"Invalid fields.","fields":{"image":"Required."}}`** — endpoint ada dan memvalidasi (`image` wajib). **Jalur sukses terverifikasi 2026-11-11 (ChiCat, 200 pertama) dan sejak itu dipakai semua 25 misi GB; metadata JSON hasil upload diverifikasi ulang lewat GET langsung — mis. ChiTurtle 2026-11-14: `{"name":"ChiTurtle","symbol":"CHITURTLE","image":"https://omk2yjrgzizuemli.public.blob.vercel-storage.com/missions/img-s3a6auhf-enFiOLbWiMVT8LHBf2dSS2U7KhKLFY.webp","description":"ChiTurtle, token maskot dari kru Chi.","website":"","x":"","telegram":""}`.** |
| 14 | `POST /api/image-upload` | **Terverifikasi** | Header `content-type` = tipe file; body = blob mentah (**bukan** multipart); sukses → `{url}`; gagal → `{error}`. **Eksekusi 2026-11-11 (probe 1×, PNG 1×1 transparan 68 byte): HTTP 200 `{"url":"https://omk2yjrgzizuemli.public.blob.vercel-storage.com/missions/img-tmhwy46q-BwVyVTdDRH7l4RE57O138BExC89ju1.png"}`** — endpoint mengunggah dan mengembalikan URL Vercel Blob asli. |

Tidak ada endpoint lain di 27 chunk JS yang diambil (±1 MB JS). Tidak ada
GraphQL, tidak ada WebSocket (wss) di bundle. Tidak ada endpoint register
khusus — "register" di pengumuman tampaknya = connect wallet + klaim faucet
(belum terverifikasi; lihat §4).

### 1.3 Alur on-chain (bukan REST — wagmi `writeContract`, Base Sepolia)

ABI lengkap (79 fragmen) tersimpan di bukti mentah (`abi_strings.txt`).
Fungsi yang terlihat di bundle:

- **Launch:** `{launchpad, "create", args:[name, symbol, uri], value: CREATION_FEE + initialBuy}`.
  Fee dibaca on-chain via `CREATION_FEE()`; docs menyebut testnet 0,0001 ETH
  (nilai on-chain belum dibaca — lihat §4). Nama 1–32 byte, ticker 1–10 byte,
  gambar di-resize 512×512, link harus https. Launch + initial buy dalam
  satu transaksi.
- **Buy:** `{launchpad, "buy", args:[token, minTokensOut]}` payable.
  **Sell:** `{launchpad, "sell", args:[token, tokensIn, minNativeOut]}`.
  Quote (view, hanya sebelum liftoff — pasca-graduasi revert `"GRADUATED"`):
  `quoteBuy / quoteSell`. Slippage default 1% (rentang UI 0,1–50%).
  **Koreksi eksekusi 2026-11-11:** `quoteNativeForTokens` dan
  `quoteTokensForNative` **tidak ada di Launchpad** (revert tanpa data di
  misi live maupun graduated) — daftar ABI bundle adalah gabungan beberapa
  kontrak. Begitu juga `WNATIVE()` (milik factory), `t0()` (milik staking),
  `dev()` (milik fee splitter), dan `launchpad()` (milik factory).
  Kepemilikan terverifikasi: factory `WNATIVE()` → WETH, factory
  `launchpad()` → launchpad, factory `getPair(T0)` → pair $T0
  `0xb1aa51DfE0D5ccDd3a27ef5fF09D94311c1884f4`, splitter `dev()` →
  `0xfE2858A4d7E3a006F17ce0be6c693EcCb42de954`, staking `t0()` → $T0.
- **Staking $T0:** `stake / unstake / claim / pending / staked / totalStaked`
  (+ `approve` ERC20).
- **Liftoff / swap:** `{router, "swapExactNativeForTokens" /
  "swapExactTokensForNative", args:[token, minOut, to, deadline]}`. Liftoff
  terjadi **di dalam tx buy** yang mengisi kurva: kelebihan buy di-refund,
  fee graduasi 3% dari native, sisa native + token masuk pool baru pada harga
  akhir kurva, sisa token cadangan dan LP token dibakar ke `0x…dEaD`. Buy yang
  berpotensi liftoff dikirim dengan gas limit 3.000.000.
- **Kurva (docs `/docs/fuel` + `/docs/liftoff`):** constant-product di virtual
  reserve; 793.100.000 token (79,31%) dijual di kurva, 206.900.000 (20,69%)
  dicadangkan untuk LP; liftoff setelah ±0,28 ETH net buy (virtual native
  reserve 0,1 ETH); fee 1% tiap buy/sell.
- **Fee split (docs `/docs/fees`):** curve trade 1% dan swap 1% → Team 30 /
  staker $T0 20 / Creator 50; creation fee → Team 70 / staker 30; liftoff
  fee 3% → Team 70 / staker 30.

### 1.4 Points Season 0 (docs `/docs/points` — aturan, bukan endpoint)

- Fuel: 1.000 pts / 1 ETH beli, hold 60 menit (LIFO), maks 1 ETH/hari/wallet
  (UTC); beli <0,0005 ETH dan beli di misi sendiri = 0 poin.
- Crew: +150 (maks 5/hari). Liftoff: +500 ke creator (≥5 wallet pendukung
  @ ≥0,01 ETH). Staking: 5.000 pts/hari dibagi pro-rata (maks 1.000/hari/
  wallet, dihitung dari min 10.000.000 $T0).
- Signal: +200 +100. Eligible: 500 poin. Alokasi 11% supply $T0 (5% Season 0,
  6% mainnet), maks 0,1%/wallet. Snapshot diumumkan 7 hari sebelumnya, sybil
  review publik, tak diklaim 90 hari masuk season berikut.
- **Catatan:** angka points di API bersifat provisional; `signal.open`
  saat discovery = `false`.

### 1.5 API lain yang terverifikasi — BUKAN Tzero (jangan dicampur)

**LayerZero Scan API** (docs resmi
`https://docs.layerzero.network/v2/tools/layerzeroscan/api`, diubah
2026-03-16): untuk melacak pesan cross-chain LayerZero messaging V2 — bukan
API launchpad Tzero dan bukan data chain Zero L1. **Eksekusi 2026-11-11 —
terverifikasi penuh dari spec OpenAPI**
(`GET https://scan-testnet.layerzero-api.com/v1/openapi`, OpenAPI 3.0.3,
servers `["https://scan-testnet.layerzero-api.com/v1"]`; spec mainnet sama
dengan servers `https://scan.layerzero-api.com/v1`): **8 path, semuanya GET**
— `/messages/latest`, `/messages/pathway/{pathwayId}`, `/messages/tx/{tx}`,
`/messages/status/{status}`, `/messages/oapp/{eid}/{address}`,
`/messages/guid/{guid}`, `/messages/wallet/{srcAddress}`, `/openapi`.
`/messages/latest` menerima `limit` (default 100), `start`, `end`,
`nextToken`, filter chain/OApp/address; respons 200 → `{data: [...]}`.
Enum `status` (10 nilai): `INFLIGHT, CONFIRMING, FAILED, DELIVERED, BLOCKED,
PAYLOAD_STORED, APPLICATION_BURNED, APPLICATION_SKIPPED, UNRESOLVABLE_COMMAND,
MALFORMED_COMMAND`. **Koreksi: `/messages/month/{date}` yang tercantum di
halaman docs TIDAK ADA di spec OpenAPI (testnet maupun mainnet) — jangan
dipakai sampai ada bukti respons nyata.** Swagger UI: Testnet
`https://scan-testnet.layerzero-api.com/v1/swagger`, Mainnet
`https://scan.layerzero-api.com/v1/swagger`. Status message terdokumentasi
(`INFLIGHT`, `CONFIRMING`, `DELIVERED`, `FAILED`, `BLOCKED`, dst).
Relevansi untuk rencana ini: rendah — hanya berguna bila
nanti perlu melacak pesan cross-chain; tidak ada endpoint mission/kurva/
liftoff/staking di sini.

**Telegram Bot API 10.4** (docs resmi `https://core.telegram.org/bots/api`,
9 Nov 2026 — dibuka langsung; fetch via `r.jina.ai` gagal karena domain
diblokir kebijakan, diganti open langsung): semua query via HTTPS ke
`https://api.telegram.org/bot<token>/METHOD_NAME`, method GET/POST, parameter
via query string, `application/x-www-form-urlencoded`, `application/json`,
atau `multipart/form-data`. Response JSON selalu punya `ok` (Boolean),
opsional `description` + `error_code`, dan `result` bila sukses.

- `getMe` — **terverifikasi**: tanpa parameter, mengembalikan info bot
  (`User`). `GET https://api.telegram.org/bot<token>/getMe`.
- `sendMessage` — **terverifikasi**: wajib `text` (1–4096 karakter);
  `chat_id` opsional kecuali untuk ephemeral reply; opsional lain
  `parse_mode`, `entities`, `link_preview_options`, `disable_notification`,
  `protect_content`, `reply_markup`, `message_thread_id`,
  `reply_parameters`, dll.
  `POST https://api.telegram.org/bot<token>/sendMessage`.

Relevansi: hanya sebagai kanal notifikasi (mis. alert liftoff/points) bila
nanti diputuskan — bukan bagian dari app Tzero.

### 1.6 Yang dicoba dan TIDAK ditemukan (bukan karena kurang mencoba)

Pencarian docs/spec (subagent, 7 pendekatan): `site:tzer0.fun docs testnet`
(tanpa hasil); `"tzer0" OR "Tzero" github` (hanya proyek tak terkait:
T-Zero AST compressor, TensorZero, TorchZero, TkZero, secretzero);
`"testnet.tzer0.fun" OR "TzeroSwap" OR "Tzero" "Zero" launchpad` (yang
muncul: blockzero, zerotick, ZeroState Labs, testnet.zero.sc, Aleph Zero,
tZERO.com); `"T0dotfun" OR "Tzero" Zero testnet launchpad mission` (yang
muncul: 0oo.fun, DoubleZero, testnet.zero.sc, Zerion ZERO); open
`https://x.com/T0dotfun/status/2117655546564337701` (**gagal, domain x.com
diblokir kebijakan** — isi tweet belum terverifikasi, klaim fitur di
pengumuman hanya bersumber dari teks yang diberikan user); pencarian ID
status `2117655546564337701` (tanpa hasil relevan).

Hasil: **tidak ada** docs resmi, OpenAPI/Swagger, GraphQL, SDK, repo GitHub,
atau changelog Tzero yang ditemukan. Semua endpoint Tzero di §1.2 berasal
dari bundle + respons nyata, bukan dari docs.

**Peringatan tabrakan nama:** jangan pakai data dari Zerion ZERO Network,
Aleph Zero, tZERO.com/tZERO Chain, Singularity ZERO, TensorZero, T-Zero
compressor, DoubleZero, ZeroState Labs, 0oo.fun, blockzero, atau
testnet.zero.sc/demo.zero.sc — semuanya proyek berbeda.

---

## 2. Alur request lengkap

### 2.1 Prinsip umum

- **Tidak ada login/session backend, tidak ada SIWE, tidak ada endpoint
  nonce/challenge.** Satu-satunya "auth" adalah koneksi wallet wagmi
  (WalletConnect / injected) + switch chain ke 84532 bila perlu.
- Semua endpoint GET Tzero bersifat **publik tanpa header auth**.
- Header request yang relevan: `content-type: application/json` untuk
  POST JSON; `content-type: <tipe file>` + body blob mentah untuk
  `POST /api/image-upload`. Tidak ada API key yang terlihat di bundle.
- State antar-request: tidak ada token/session server. State klien: alamat
  wallet (lowercase untuk points), `?fresh=<ms>` cache-buster setelah
  mutasi, cursor `nextBefore` (`"<block>:<logIndex>"`) untuk trades,
  `nextCursor` untuk leaderboard.

### 2.2 Membaca data (read-only, aman diulang)

```
GET  /api/home                          -> ringkasan + king + closest + top
GET  /api/stats                         -> stats saja
GET  /api/feed                          -> 40 item trade/liftoff terbaru
GET  /api/missions/{token}              -> detail misi + trades + holders + reserves
GET  /api/missions/{token}/trades?limit=&before=<block>:<logIndex>
GET  /api/missions/{token}/candles?interval=1m|5m|15m|1h|4h
GET  /api/points/stats                  -> status season 0
GET  /api/points/leaderboard?limit=&cursor=
GET  /api/points/{address-lowercase}    -> poin + daftar actions wallet
POST /api/rpc  {"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}
```

Polling yang dipakai frontend: feed 15 dtk, home 20 dtk, stats 30 dtk.
Untuk client sendiri, polling ≤ interval itu sudah cukup; jangan lebih
sering (hormati rate limit; 429 belum pernah teramati, tapi endpoint ini
tidak terdokumentasi sehingga batasnya tidak diketahui).

### 2.3 Menulis on-chain (butuh wallet + persetujuan user tiap transaksi)

Urutan umum: baca quote/state lewat `eth_call` (via `/api/rpc` atau
`https://sepolia.base.org` langsung) → minta persetujuan user → kirim
`writeContract` → tunggu receipt → verifikasi lewat
`GET /api/missions/{token}?fresh=<ms>` dan `tx-history` on-chain.

- **Launch mission:** (a) upload gambar → `POST /api/image-upload` →
  `{url}`; (b) upload metadata → `POST /api/metadata-upload`
  `{name, symbol, image, description, website, x, telegram}` → `{url}`;
  (c) `create(name, symbol, uri)` dengan `value = CREATION_FEE +
  initialBuy`. Aturan input: nama 1–32 byte, ticker 1–10 byte, gambar
  512×512, link https.
- **Buy:** baca `quoteBuy` → `buy(token, minTokensOut)` payable, slippage
  default 1%. **Sell:** `sell(token, tokensIn, minNativeOut)`.
- **Liftoff:** tidak ada tombol/transaksi liftoff terpisah — liftoff
  terjadi di dalam tx buy yang mengisi kurva (gas limit 3.000.000 untuk
  buy yang berpotensi liftoff; kelebihan buy di-refund).
- **Stake $T0:** `approve` (ERC20) → `stake` / `unstake` / `claim`;
  baca `pending / staked / totalStaked`.
- **Faucet:** tidak ada endpoint — user membuka tautan eksternal
  (Coinbase / Superchain / Alchemy) dan klaim di sana. Client hanya
  boleh menampilkan tautan, bukan mengotomasi klaim pihak ketiga.

### 2.4 Points signal (satu-satunya flow bertanda tangan)

Hanya terlihat di bundle; **belum terverifikasi** end-to-end (butuh
signature wallet + verifikasi isi post di server yang tidak terlihat).

1. Validasi URL post: harus `https`, host `x.com`/`twitter.com` (boleh
   `www.`/`mobile.`), path `/{handle}/status/{id}` atau
   `/i/web/status/{id}`; `tweetId` diambil, nol depan dibuang.
2. `issuedAt = new Date().toISOString()`; `nonce` = 12 byte acak → 24 hex.
3. User menandatangani (personal_sign) pesan persis ini:
   ```
   Tzero Pre-flight Points: link my X post
   Wallet: ${address}
   Post: ${tweetId}
   Follow @T0dotfun: ${follow ? "yes" : "no"}
   Issued at: ${issuedAt}
   Nonce: ${nonce}
   ```
4. `POST /api/points/signal` body
   `{address, tweetUrl, follow, issuedAt, nonce, signature}`.
5. Kode seperti `T0-0D4F44F4` harus dicantumkan di isi post X; cara server
   memverifikasi isi post tidak terlihat di bundle.

### 2.5 Alur Telegram (opsional, kanal notifikasi)

```
GET  https://api.telegram.org/bot<token>/getMe
POST https://api.telegram.org/bot<token>/sendMessage
     {chat_id, text, parse_mode?, disable_notification?}
```

Token bot dan `chat_id` hanya dari user (bukan dari discovery). Dipakai
untuk alert (mis. misi mendekati liftoff, perubahan points) — bukan untuk
transaksi.

---

## 3. Usulan perubahan / fitur

Tidak ada kode project yang sudah ada untuk diubah — semua item di bawah
adalah **file baru** di `~/workspace/tzero-testnet/`, dan **belum dibuat**
(menunggu persetujuan). Setiap item: apa, file target, alasan, bukti.

| # | Usulan | File target (baru) | Alasan | Sumber bukti |
|---|---|---|---|---|
| 1 | Modul config: chain 84532, RPC, explorer, alamat 7 kontrak, nama/versi app | `src/tzero/config.ts` | Satu sumber kebenaran; mencegah hardcode chain Zero yang salah di mana-mana | §1.1 (bundle + docs `/docs/contracts` + `eth_chainId`) |
| 2 | Client read-only bertipe untuk 11 endpoint GET/POST terverifikasi, dengan timeout, retry 429 (`retry_after`), dan cache `no-store` | `src/tzero/api.ts` | Endpoint tidak terdokumentasi — client harus defensif terhadap perubahan field; polling dibatasi interval frontend | §1.2 (respons nyata 12 request, semua 200) |
| 3 | Modul points read-only: stats, leaderboard (cursor), detail alamat, parser actions | `src/tzero/points.ts` | Points adalah metrik utama Season 0; datanya provisional sehingga perlu ditandai di UI/log | §1.2 #7–9, §1.4 |
| 4 | Modul baca on-chain (viem `eth_call`): `CREATION_FEE()`, `VIRTUAL_NATIVE()`, `GRADUATION_FEE_BPS()`, quote buy/sell, staking reads; RPC langsung `https://sepolia.base.org` (bukan proxy `/api/rpc`) | `src/tzero/chain.ts` | Nilai-nilai ini belum terverifikasi — harus dibaca on-chain dulu sebelum dipakai di flow tulis; RPC langsung lebih aman daripada proxy tanpa auth | §1.3, §4 |
| 5 | Flow tulis berizin eksplisit: launch, buy, sell, stake/unstake/claim — tiap transaksi menampilkan ringkasan + estimasi, lalu minta persetujuan user sebelum kirim; verifikasi pasca-tx via `?fresh=` + receipt | `src/tzero/writes.ts` | Transaksi tidak bisa dibatalkan; aturan tugas melarang ubah parameter finansial tanpa user | §2.3 (bundle + docs `/docs/launch`, `/docs/fuel`) |
| 6 | Monitor liftoff: polling `/api/home` (closest-to-liftoff) + `/api/feed`, alert saat progress ≥ ambang yang ditentukan user | `src/tzero/liftoff.ts` | Fitur inti testnet; data sudah tersedia publik | §1.2 #1, #3; observasi live browser |
| 7 | Faucet: tampilkan tautan eksternal saja (Coinbase, Superchain, Alchemy); JANGAN mengotomasi klaim | `src/tzero/faucet.ts` | Tidak ada endpoint faucet; otomasi klaim pihak ketiga berisiko diblokir/dituduh abuse | §1.1 (bundle: hanya tautan) |
| 8 | Signal points: builder payload + validasi URL + template pesan personal_sign (persis §2.4); pengiriman hanya setelah user menandatangani di wallet-nya sendiri | `src/tzero/signal.ts` | Satu-satunya flow bertanda tangan; template harus persis agar tidak ditolak server | §2.4 (bundle) |
| 9 | Notifikasi Telegram: health check `getMe` + `sendMessage` untuk alert liftoff/points | `src/telegram/notify.ts` | Kanal alert yang docs-nya terverifikasi resmi; token/chat_id dari user | §1.5 (Telegram Bot API 10.4) |
| 10 | Upload metadata/gambar: client `POST /api/metadata-upload` dan `POST /api/image-upload` sesuai format bundle (JSON vs blob mentah), dengan uji manual dulu karena belum terverifikasi | `src/tzero/upload.ts` | Dibutuhkan alur launch; format body sudah terlihat di bundle tapi belum ada respons nyata | §1.2 #13–14 |
| 11 | Tes read-only + skrip verifikasi: assert respons 11 endpoint terverifikasi, assert chainId 84532 + alamat kontrak on-chain | `tests/tzero-read.test.ts`, `scripts/verify-chain.ts` | Mencegah regresi diam-diam saat API tak terdokumentasi berubah | §1.2, §1.3 |
| 12 | Dokumen pendukung: `.env.example` (tanpa secret; hanya RPC publik + opsional token Telegram), `README.md` project, `AGENTS.md` project (dibuat SETELAH fase rencana, atas persetujuan) | root project | Menutup celah §0: project belum punya AGENTS.md dan konvensi sendiri | §0 |

Tidak ada item yang menyentuh config produksi, secret, atau parameter
finansial/trading — semuanya menunggu input user.

---

## 4. Yang belum terverifikasi / mentok, beserta alasannya

1. **Seluruh API Tzero di docs resmi / OpenAPI / SDK / GitHub / changelog:
   tidak ditemukan.** 7 pendekatan pencarian berbeda (lihat §1.6) tidak
   menghasilkan satu pun. Kemungkinan: docs belum dipublikasikan untuk
   testnet, atau hanya tersedia in-app (`/docs/*`).
2. **Isi tweet @T0dotfun status 2117655546564337701: belum terverifikasi.**
   `x.com` diblokir oleh kebijakan tool. Klaim fitur (register, klaim test
   ETH, launch 0,0001 test ETH, fuel, liftoff, stake $T0, Points Season 0)
   hanya bersumber dari teks pengumuman yang diberikan user.
3. **POST `/api/points/signal`, `/api/metadata-upload`, `/api/image-upload`:
   belum terverifikasi.** Hanya terlihat di bundle; tidak diuji karena
   butuh signature wallet / file. Butuh uji manual dengan wallet user di
   fase eksekusi (atas persetujuan).
4. **Nilai on-chain `CREATION_FEE()`, `VIRTUAL_NATIVE()`,
   `GRADUATION_FEE_BPS()`, `DEPLOY_BLOCK`, `INDEXER_CONFIRMATIONS`:
   belum terverifikasi.** Env server tidak terlihat di bundle; pembacaan
   `eth_call` belum dilakukan karena lingkungan discovery tidak punya
   `keccak`/`cast`/`ethers` untuk menghitung selector — bisa dilakukan di
   fase rencana lanjutan / eksekusi (item §3 #4).
5. **Halaman docs yang belum dibaca penuh:** overview, getting-started,
   tzeroswap, t0-staking, creator, faq (baru contracts, fees, fuel,
   launch, liftoff, points yang diambil). Juga `/m/{token}` dan
   `llms.txt` belum dicoba.
6. **Log jaringan per-request dari browser: tidak tersedia.** Panel
   Network DevTools tidak dapat diakses lewat tool browser yang ada
   (view-source ditolak validasi, shortcut DevTools tidak membuka panel).
   Karena itu base URL API dan urutan request saat load tidak bisa
   dinamai dari observasi browser — kekosongan ini ditutup oleh analisa
   bundle + respons nyata (§1.2), bukan oleh HAR.
7. **Fetch via `r.jina.ai`: gagal (domain diblokir kebijakan).** Diganti
   open langsung (Telegram docs berhasil; X tetap gagal karena
   `x.com` juga diblokir).
8. **LayerZero Scan API: base host + method per endpoint baru sebagian
   terverifikasi** (hanya tersirat dari URL Swagger UI). Perlu baca
   spesifikasi OpenAPI-nya bila jadi dipakai.
9. **Zero L1 mainnet 30 Nov 2026: hanya sumber sekunder** (cryptocompass,
   TokenPost), belum dikonfirmasi docs resmi.
10. **Deployment Vercel kedua (`tzero-app.vercel.app`, host metadata URI
    $T0): belum ditelusuri.** Mungkin environment staging/preview — jangan
    diasumsikan sama dengan `testnet.tzer0.fun` sebelum diperiksa.
11. **Tidak ada proteksi yang ditemui** pada GET publik (tanpa
    captcha/anti-bot) selama discovery; discovery berhenti di observasi
    resource klien sesuai batasan. Bila eksekusi nanti menemui proteksi
    (captcha/rate limit), berhenti di bagian itu dan laporkan.

## 5. Risiko / efek samping & urutan eksekusi yang disarankan

### Risiko

- **API tak terdokumentasi bisa berubah tanpa pemberitahuan.** Semua
  endpoint §1.2 ditemukan dari bundle, bukan dari docs. Field bisa
  berganti nama/hilang; client harus gagal secara eksplisit (bukan diam)
  dan tes read-only (§3 #11) harus jalan sebelum tiap rilis.
- **Testnet ≠ Zero.** Salah mengira chain (mis. memakai chain ID proyek
  lain) berarti transaksi terkirim ke chain yang salah. Selalu assert
  chainId 84532 + alamat kontrak dari `config.ts` sebelum transaksi.
- **Points provisional + aturan sybil.** Poin bisa berubah/dibatalkan
  (provisional, snapshot diumumkan 7 hari sebelumnya, sybil review
  publik). Jangan janjikan poin sebagai hasil pasti.
- **`/api/rpc` adalah proxy JSON-RPC publik tanpa auth.** Untuk baca
  chain, lebih aman pakai `https://sepolia.base.org` langsung; jangan
  kirim transaksi lewat proxy yang tidak kita kendalikan.
- **Transaksi tidak bisa dibatalkan.** Launch/buy/sell/stake memakai
  test ETH, tapi tetap butuh persetujuan eksplisit user tiap transaksi
  dan verifikasi pasca-tx. Buy yang berpotensi liftoff memakai gas
  3.000.000 — mahal di testnet bila gagal.
- **Signal points:** pesan yang ditandatangani mengikat alamat wallet
  ke post X; verifikasi isi post di server tidak terlihat — risiko
  penolakan diam-diam. Uji dengan satu signal dulu sebelum mengandalkan.
- **Faucet pihak ketiga:** salah satu butuh 0,001 ETH mainnet; jangan
  mengotomasi klaim.
- **Tidak ada breaking change** yang diusulkan terhadap apa pun yang
  sudah berjalan — semua item §3 adalah file baru.

### Urutan eksekusi yang disarankan (setelah persetujuan)

1. **Baca saja dulu:** §3 #1 (config) → #2 (client read-only) → #11
   (tes read-only). Verifikasi 11 endpoint + chainId + alamat kontrak.
2. **Baca points:** §3 #3, lalu #6 (monitor liftoff, read-only + alert).
3. **Baca on-chain:** §3 #4 (`eth_call` untuk CREATION_FEE dkk.) —
   menutup celah §4 #4 sebelum flow tulis apa pun.
4. **Notifikasi:** §3 #9 (Telegram `getMe` + `sendMessage` uji) — butuh
   token + `chat_id` dari user.
5. **Upload (belum terverifikasi):** §3 #10 — uji manual
   metadata/image upload, laporkan hasilnya sebelum dipakai launch.
6. **Tulis, hanya atas persetujuan + parameter dari user:** §3 #5
   (launch/buy/sell/stake) dan §3 #8 (signal) — satu transaksi uji
   kecil dulu, verifikasi receipt + `?fresh=`, baru lanjut.
7. **Dokumen:** §3 #12 (README, `.env.example`, `AGENTS.md` project).

---

*Akhir rencana. Menunggu persetujuan Cici sebelum eksekusi apa pun.*

---

## 6. Hasil eksekusi (2026-11-11, fase read-only + tulis ber-gate)

Eksekusi mengikuti urutan §5. Tidak ada transaksi on-chain yang dikirim,
tidak ada sign-in, tidak ada klaim faucet. Semua request uji berjarak
≥1 detik (probe POST masing-masing tepat 1×); tidak ada 429 / `retry_after`
di seluruh eksekusi. Bukti mentah: `/tmp/tzero-exec/` (verifikasi endpoint),
`/tmp/tzero-exec-chain/` (on-chain), `/tmp/tzero-exec/docs/` + `/tmp/tzero-exec/pages/`
(docs in-app).

### 6.1 Verifikasi ulang 11 endpoint — semua tetap terverifikasi

`GET /api/home` (5.544 B; `missionsLaunched: 6226, liveMissions: 4042,
liftoffs: 2184`, king $OIYV 99,42%), `GET /api/stats` (182 B; angka sudah
berubah vs `/api/home` beberapa detik kemudian — data live), `GET /api/feed`
(40 item; pertama `kind: liftoff, missionId: 6223, symbol: JUQU`),
`GET /api/missions/0x1552…FED4` ($T0: 255.851 B, `graduated: true,
progressPercent: 100, mcap: "138972.65…"`, 2127 topHolders, 200 trades),
`GET /api/missions/{token}/trades?limit=5` (`total: 15542,
nextBefore: "57133510:21"`), `GET /api/missions/{token}/candles?interval=1h`
(176 candle, bertambah dari 175), `GET /api/points/stats`
(`wallets: 4954, eligibleWallets: 2682, totalPoints: 4278246.61,
signal.open: false`), `GET /api/points/leaderboard?limit=5` (rank 1:
`0x7076…a050, total: 27551.33`), `GET /api/points/0x7076…a050` (rank 1,
`provisional: true, eligible: true, actions: 20`),
`GET /api/metadata-upload` (`{"enabled":true}`),
`POST /api/rpc` (`eth_chainId` → `0x14a34` = 84532).

**Candles — semua interval kini terverifikasi:** 1m (1000 candle, terpotong
di 1000), 5m (1000), 15m (655), 4h (45). Interval `1d` tidak diuji — tidak
ada di bundle, mengujinya berarti menebak.

### 6.2 Tiga POST yang belum terverifikasi — status baru

- `POST /api/image-upload` → **terverifikasi** (200 + URL Vercel Blob asli,
  lihat §1.2 #14). File yang terunggah hanya PNG 1×1 transparan uji.
- `POST /api/metadata-upload` → **terverifikasi sebagian** (400,
  `image: Required`; tidak ada record yang dibuat). Jalur sukses belum.
- `POST /api/points/signal` → **terverifikasi sebagian** (403,
  `code: closed`). Validasi body/signature dan jalur sukses belum; tidak
  bisa diuji sampai pengumuman pembukaan signal.

### 6.3 Docs in-app lengkap — 12/12 halaman terbaca

Enam halaman yang tersisa (overview, getting-started, tzeroswap, t0-staking,
creator, faq) dibaca penuh; tidak ada endpoint/API baru di dalamnya. Fakta
baru yang terverifikasi:

- Overview: tiap misi = ERC-20 polos, 1.000.000.000 token, sekali mint, tanpa
  mint/owner/pause/blacklist/transfer tax. Creator bisa first buy dalam
  transaksi yang sama dengan launch. 50% fee ke creator, 20% ke staker $T0.
  **"Zero mainnet is expected in Q4 2026. Until Zero opens a testnet, Tzero
  runs on Base Sepolia with the same contracts."** — ini menggantikan klaim
  "30 Nov 2026" dari sumber sekunder (§4 #9 tertutup dengan tanggal resmi,
  tanpa tanggal pasti).
- Getting-started: tabel network resmi (Base Sepolia, RPC
  `https://sepolia.base.org`, chain 84532, ETH, sepolia.basescan.org) —
  menguatkan §1.1 dari sumber docs. Faucet: Coinbase (sign in), Superchain
  (GitHub/onchain identity), Alchemy (butuh 0,001 ETH mainnet).
- TzeroSwap: AMM port Uniswap V2, pool = token misi + WETH, hanya launchpad
  yang bisa membuat pool dan hanya saat liftoff. Fee swap 1% di sisi native;
  LP tidak mendapat fee (LP terkunci di `0x…dEaD`).
- T0-staking: $T0 = Mission 000, tanpa presale/private round. Stake/unstake
  kapan saja, tanpa lock. Reward dalam native (ETH testnet), dari 20% fee
  trading + 30% fee creation/liftoff; reward dikreditkan dari blok berikut
  ("Queued for next block") untuk mencegah stake–trigger fee–unstake dalam
  satu transaksi.
- Creator: daftar misi per wallet + fee creator yang bisa diklaim sekaligus
  (nama fungsi kontrak claim-all tidak disebut di docs — tetap belum
  terverifikasi).
- FAQ: testnet ETH tidak bernilai; creator tidak bisa rug (likuiditas di
  kurva/launchpad sebelum liftoff, LP di `0x…dEaD` sesudahnya); supply tidak
  bisa berubah; revert biasanya slippage atau saldo kurang; misi baru
  menampilkan "Indexing your mission…" (indexer membaca blok baru tiap
  beberapa detik — konsisten dengan `INDEXER_CONFIRMATIONS` default 2);
  **nama/ticker tidak unik — $T0 asli adalah Mission 000 di alamatnya**
  (risiko impersonasi: validasi alamat di client); disclaimer risiko.

**`/llms.txt` dipastikan TIDAK ADA** (3 pendekatan: `llms.txt` dan
`llms-full.txt` sama-sama 404 dengan fallback HTML SPA 52.254 B; tidak ada
referensi `llms` di 6 halaman docs). **`/m/{token}` ADA** (200; shell
termudah, detail misi diambil client-side via `GET /api/missions/{token}`).

**Deployment Vercel kedua `tzero-app.vercel.app` — BUKAN setara testnet,
jangan dipakai sebagai sumber data.** Build berbeda (hash chunk berbeda,
`Age` cache ~6,2 hari), `/api/home` → 404, `/api/stats` → 200 tapi semua
nol (backend/indexer kosong, kemungkinan preview tanpa env).

### 6.4 On-chain — konstanta, quote, dan koreksi ABI

Semua via `eth_call`/`eth_getCode`/`eth_getBalance` ke
`https://sepolia.base.org` (±70 call, jeda 600–700 ms, tanpa 429),
block 57.134.995. Ketujuh alamat kontrak punya code (Launchpad 10.108 B,
factory 8.843 B, router 3.531 B, splitter 4.016 B, staking 3.319 B,
$T0 1.922 B, WETH 2.041 B).

| Call | Nilai terverifikasi |
|---|---|
| `CREATION_FEE()` | 0,0001 ETH (100000000000000 wei) — cocok dengan pengumuman |
| `VIRTUAL_NATIVE()` | 0,1 ETH |
| `VIRTUAL_TOKEN()` | 1.073.000.000 token |
| `GRADUATION_FEE_BPS()` | 300 (3%) |
| `CURVE_SUPPLY()` / `LP_SUPPLY()` | 793.100.000 / 206.900.000 |
| `tokenCount()` | 6228 (cocok dengan `/api/home` saat itu) |
| `splitter()` | = alamat fee splitter |
| `quoteBuy(ZR0, 0.001 ETH)` | 1.024.733,167 ZR0; fee 0,00001 ETH (1% ✓); refund 0 |
| `quoteSell(ZR0, 1000 token)` | 0,0000009535 ETH; fee ~1% ✓ |
| `curve(ZR0)` | creator `0x4aed…776`, id 5205, graduated false, pair `0x0`, vNative 0,3214729 ETH, vToken 333.776.190,78, realNative 0,2214729 ETH, sold 739.223.809,22 — konsistensi: vNative − realNative = 0,1 ETH; vToken + sold = 1.073.000.000; sold/793,1 jt = 93,2% (cocok dengan API 93,2%) |
| `curve(T0)` | creator `0xfE28…de954`, id 0, graduated true, pair `0xb1aa…84f4`, vNative 0,383351196856020008 ETH, vToken 279.900.000, realNative 0, sold 793.100.000 |
| $T0 | name `Tzero`, symbol `T0`, decimals 18, totalSupply 1.000.000.000; `balanceOf(staking)` = `totalStaked()` persis |
| Staking `totalStaked()` | 933.513.292,51 $T0 (bergerak; saat smoke berikutnya 933.513.364,51) |
| WETH | `Wrapped Ether` / `WETH` / 18 |
| Saldo | Launchpad 26,282 ETH; staking 6,554 ETH |
| Pair $T0 | token0 = $T0, token1 = WETH; reserves 635.433,26 T0 / 88,286 ETH; LP totalSupply 7.426,77 |

**Yang revert / tidak ada (nama fungsi yang dicoba tercatat):**
`GRADUATION_FEE()`, `VIRTUAL_RESERVE()`, `FEE_BPS()` — tidak ada di
Launchpad. `quoteBuy`/`quoteSell` pada token graduated revert `"GRADUATED"`
($T0 dan FAR). `quoteNativeForTokens`/`quoteTokensForNative` revert tanpa
data di misi live maupun graduated — tidak ada di Launchpad. `WNATIVE()`,
`t0()`, `dev()` revert di Launchpad (pemilik sebenarnya: factory, staking,
splitter — lihat §1.3). `launchpad()` revert di router.

**Sourcify (pengganti Basescan):** Launchpad dan $T0 **exact_match**
(diverifikasi 2026-11-04). Halaman Basescan via browser 403, API V1
deprecated, API V2 butuh key — verifikasi langsung Basescan **belum
terverifikasi**; klaim docs "all verified on Basescan" didukung tidak
langsung oleh Sourcify.

**Dua observasi terbuka (ditandai, bukan kesimpulan):**
1. **Progress API bisa tertinggal dari chain.** FAR tampil 95,59% di
   `/api/home` padahal `progressBps` on-chain sudah 10000 (graduated).
   Jangan andalkan progress API untuk keputusan waktu tembak; verifikasi
   `progressBps`/`curve()` on-chain. Sudah dicatat di `src/tzero/liftoff.mjs`
   dan `AGENTS.md`.
2. **Harga pool vs harga API $T0 belum dipastikan.** Dari reserve pair,
   harga AMM ≈ 0,0001389 ETH/T0 (mcap implisit ~139.000 ETH), sedangkan API
   menampilkan mcap ~1,19 ETH — kemungkinan API memakai harga akhir kurva
   (vNative/vToken ≈ 1,37e-9 ETH/token → ~1,37 ETH), bukan harga pool live.

**Tetap belum terlihat:** `DEPLOY_BLOCK` / `INDEXER_CONFIRMATIONS` (env
server, bukan data on-chain). Isi tweet X (x.com diblokir).

### 6.5 Telegram Bot API — terverifikasi ulang

`browser.open https://r.jina.ai/https://core.telegram.org/bots/api` gagal
(domain diblokir kebijakan — diverifikasi sendiri); open langsung
`https://core.telegram.org/bots/api` berhasil, Bot API **10.4 (9 Nov 2026)**.
Bentuk request: `https://api.telegram.org/bot<token>/METHOD_NAME`, GET/POST,
respons JSON selalu punya `ok`. `getMe` tanpa parameter; `sendMessage`
wajib `text` 1–4096 karakter, `chat_id` opsional kecuali ephemeral reply.
Baru di 10.4: `direct_messages_topic_id`, `ephemeral_message_parameters`,
`allow_paid_broadcast`, `message_effect_id`, `suggested_post_parameters`.

### 6.6 Kode yang dibangun (fase read-only + tulis ber-gate)

Project `~/workspace/tzero-testnet/` (Node 24 ESM, satu dependensi: `ethers`
v6). Modul: `src/tzero/config.mjs`, `http.mjs` (backoff + jitter, hormati
429/`Retry-After`), `api.mjs`, `points.mjs`, `chain.mjs`, `liftoff.mjs`,
`faucet.mjs` (tautan saja), `signal.mjs` (builder payload, tidak sign),
`upload.mjs`, `writes.mjs` (builder request + broadcast ber-gate:
`{confirm: true}` + signer dari user, tanpa itu menolak),
`src/telegram/notify.mjs`, `scripts/smoke.mjs`, `scripts/verify-chain.mjs`,
`tests/tzero.test.mjs`, `README.md`, `AGENTS.md` (minimal, baru dibuat —
sebelumnya tidak ada di root project), `.env.example`, `.gitignore`.

**Perubahan dari rencana §3:** modul ditulis sebagai JavaScript ESM (`.mjs`)
bukan TypeScript (`.ts`) — menghindari toolchain build; tidak ada file
`.ts` di project. Isi dan nama modul tetap mengikuti tabel §3.

**Verifikasi kode:**
- `node --check` — 14/14 file OK.
- `npm test` (unit offline) — **10/10 lulus** (config chain 84532, backoff,
  validasi URL tweet, template pesan signal, builder tulis + gate broadcast,
  liftoff murni, faucet).
- `npm run smoke` (live read-only) — **OK**: `/api/home` (6228/2192),
  `/api/points/stats` (4954), chainId 84532, code di ketujuh alamat kontrak.
- `npm run verify-chain` — OK: konstanta launchpad + $T0 + staking +
  factory/splitter (nilai sama persis dengan discovery independen §6.4).
- **Bug yang ditemukan smoke test:** `assertChainId` membandingkan BigInt
  ethers dengan Number secara strict sehingga selalu gagal ("got 84532,
  expected 84532"). Diperbaiki dengan normalisasi ke Number
  (`src/tzero/config.mjs`) + regression test BigInt
  (`tests/tzero.test.mjs`).

**Skill generik (aturan #9):** `bonding-curve-launchpad` — salinan
self-contained dari modul di atas + `SKILL.md` generik (tanpa nama project).
Lokasi: `~/workspace/custom-skills/bonding-curve-launchpad/` dan
`~/.agents/skills/bonding-curve-launchpad/`.

### 6.7 Yang TIDAK dikerjakan — menunggu input user

- Transaksi apa pun (launch/buy/sell/stake/claim/signal): butuh parameter
  dari user (nama/symbol/uri misi, jumlah, slippage) + persetujuan eksplisit
  per transaksi. Modul `writes.mjs` sudah siap dan ber-gate.
- Telegram `getMe`/`sendMessage` live: butuh token bot + chat_id dari user.
- Uji jalur sukses `POST /api/metadata-upload`: butuh metadata misi nyata
  (dengan `image` dari URL hasil upload gambar).
- Uji signal end-to-end: butuh pembukaan signal dari pengumuman + signature
  wallet user atas post X yang nyata.

### 6.8 Penutupan celah §4

| Celah | Status sesudah eksekusi |
|---|---|
| #1 docs resmi Tzero | Tetap tidak ditemukan (7+ pendekatan); docs in-app kini 12/12 terbaca |
| #2 isi tweet X | Tetap belum terverifikasi (x.com diblokir) |
| #3 POST signal/metadata/image-upload | Signal: gate tertutup (403 closed). Metadata: validasi teramati (400). Image: **terverifikasi** |
| #4 nilai on-chain | **Tertutup.** CREATION_FEE dkk. terbaca + cross-check dua jalur independen |
| #5 sisa docs / `/m/{token}` / `llms.txt` | **Tertutup.** 6 halaman dibaca; `/m/{token}` ada; `llms.txt` dipastikan tidak ada |
| #6 log jaringan browser | Tetap tidak tersedia; ditutup oleh analisa bundle + respons nyata |
| #7 `r.jina.ai` | Tetap diblokir; diganti open langsung |
| #8 LayerZero Scan base host + method | **Tertutup.** Spec OpenAPI testnet + mainnet; koreksi: `/messages/month/{date}` tidak ada di spec |
| #9 tanggal mainnet | **Tertutup dengan koreksi:** Q4 2026 per docs resmi in-app (tanpa tanggal pasti) |
| #10 deployment Vercel kedua | **Tertutup.** Stale, backend kosong — jangan dipakai |
| #11 proteksi | Tidak ada proteksi ditemui pada GET publik selama eksekusi |

### 6.9 Otomatisasi (2026-11-11 — atas persetujuan user "semuanya")

**Wallet otomatisasi — dibuat, hanya alamat yang dilaporkan:**
- Alamat: `0xbF359a64dF4E37f0D5817a2C700e592016425501` (Base Sepolia testnet).
- Private key dibuat dengan `ethers.Wallet.createRandom()` via
  `scripts/create-wallet.mjs` (idempotent — tidak membuat ulang bila `.env`
  sudah berisi key) dan disimpan di `.env` mode **600** (`-rw-------`).
  Key TIDAK PERNAH dicetak di log/chat/memory. Wallet ini testnet saja —
  jangan dipakai untuk mainnet/dana asli.
- Saldo saat aktivasi: **0.0 test ETH** — wallet belum didanai. Funding
  hanya lewat faucet eksternal (tautan di `src/tzero/faucet.mjs`):
  Coinbase (sign in), Superchain (GitHub/onchain identity), Alchemy
  (butuh 0,001 ETH mainnet). Klaim faucet TIDAK diotomasi.

**Faucet pk910 — API sesi mining (read-only, terverifikasi 2026-11-11):**
- Endpoint publik `GET /api/getSessionStatus?session=<uuid>&details=1`
  (HTTP 200) — ditemukan dari bundle `js/powfaucet.js` (client
  `getSessionStatus`, `getSession`, `getFaucetConfig`; path API memakai
  prefix `/api`, tanpa prefix 404). `POST /startSession` dan
  `POST /claimReward` adalah WRITE — TIDAK PERNAH dipakai (klaim manual
  oleh user di browser).
- Respons: `status` ("running"), `balance` (wei, saldo mining yang belum
  diklaim), `target` (alamat wallet), `tasks[0].timeout` (akhir jendela
  mining 12 jam), `details.data` (`pow.hashrate`, `pow.shareCount`,
  `pow.lastNonce`), `details.claim` (null bila belum klaim).
- Config live: minClaim 0,05 ETH, maxClaim 2,5 ETH, sesi 24 jam, jendela
  mining 12 jam.
- Monitor: `scripts/watch-faucet-session.mjs --session <uuid>` (hanya GET,
  state `state/faucet-session-state.json`, lapor bila saldo melewati
  kelipatan 0,5 ETH / status berubah / claim terdeteksi / jendela habis).
  Cron `tzero-faucet-session-watch` tiap 15 menit DIBUAT 2026-11-11 12:55
  WIB lalu DIHAPUS 13:11 WIB atas permintaan user (dia pantau manual di
  browser) — skrip tetap ada untuk pemakaian manual. Sesi yang dipantau:
  `97dbd70b-181a-4620-ab8f-25733d0d06db` → wallet #5, mulai 2026-11-11
  12:47 WIB, jendela s.d. 2026-11-12 00:47 WIB, saldo awal 0,0088 ETH,
  hashrate ~410 H/s; saldo tidak bergerak sejak 12:52 WIB (29 shares —
  mining tampak diam saat terakhir dicek).
- **Klaim (POST `/api/claimReward`, terverifikasi dari bundle client
  2026-11-11):** `POST https://sepolia-faucet.pk910.de/api/claimReward`,
  `Content-Type: application/json`, body `{"session": "<uuid>"}` — tanpa
  wallet/signature (session UUID satu-satunya kredensial); respons JSON,
  `status === "failed"` = gagal (ada `failedCode`/`failedReason`).
  Dipakai HANYA dengan `--claim` + approval per-sesi di state
  (`autoClaim: true`): user approve 2026-11-11 13:00 WIB untuk sesi
  `97dbd70b…` SAJA, klaim saat saldo ≥ 2,5 ETH; sesi lain butuh approval
  baru tiap sesi. Terverifikasi tidak klaim prematur (saldo 0,0088 <
  2,5 → "no change").

**Monitor otomatis — AKTIF (hook `tzero-liftoff`, polling 15 menit):**
- Script: `~/hooks/scripts/tzero-liftoff.sh` (bash + curl + jq, tanpa
  secret, hanya GET `/api/home` publik). State:
  `~/hooks/state/tzero-liftoff.json`. Wake hanya bila: misi baru melewati
  95%, king berubah, atau jumlah liftoff bertambah.
- Dry-run: keputusan **wake** dengan payload benar (5 misi baru ≥95%,
  king NEXAP81, liftoffs 2343) dan state TIDAK ditulis saat dry-run
  (seed uji tetap utuh). Live run pertama: **silent** (baseline
  terbentuk: king NEXAP81, liftoffs 2343, 5 misi terpantau). Hook
  terverifikasi enabled, delivery ke chat WhatsApp ini.
- CLI yang sama: `scripts/monitor.mjs` (stateful, idempotent — putaran
  kedua tanpa perubahan melaporkan "No new events"). Dua bug diperbaiki
  saat smoke: (a) `diffEvents` sempat mengirim points-snapshot di tiap
  putaran — kini hanya bila total berubah; (b) `king-changed` sempat
  menampilkan from "none" — kini simbol king disimpan di state.
- Alert Telegram: ter-wire di monitor (terkirim bila
  `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` diset di `.env`), saat ini
  tidak aktif — token + chat_id masih menunggu dari user.

**Autofuel — DIBANGUN, DRY-RUN, belum live:**
- `scripts/autofuel.mjs` + `src/tzero/autofuel.mjs` (logika murni) +
  `config/automation.json` (`enabled: false`, semua parameter finansial
  masih `null` — sengaja, karena parameter finansial hanya dari user).
- Dry-run: mencetak rencana saja, tidak broadcast. `--live` DITOLAK
  dengan pesan jelas selama config belum lengkap (diverifikasi: exit 1
  + daftar kekurangan). Live butuh: `enabled: true` + semua parameter
  terisi + flag `--live` + wallet terdanai.
- Pengaman: satu beli per misi (state), cap harian per hari UTC,
  cek ulang `progressBps` on-chain sebelum beli (pelajaran FAR),
  quote + `minTokensOut` dari slippage, cek saldo + cadangan gas.
- Unit test: 14/14 lulus (10 lama + 4 baru: validasi config, seleksi
  kandidat, min-out/cap harian, idempotensi monitor).
- **Masih butuh dari user untuk mengaktifkan:** `minProgressPercent`,
  `buyEthPerMission`, `maxSpendEthPerDayUtc`, `maxBuysPerDay`
  (slippage default 100 bps, cadangan gas 0,002 ETH).

### 6.10 Bridge Sepolia -> Base Sepolia (2026-11-11)

**Bisa.** Rute kanonik OP Stack, terverifikasi dari docs resmi Base
(`docs.base.org/specifications/reference/base-contracts`, update
2026-11-10) dan spec OP Stack (`specs.optimism.io`, L1StandardBridge):
- `L1StandardBridge` (Sepolia): `0xfd0Bf71F60660E2f608ed56e1659C450eB113120`
- `L2StandardBridge` (Base Sepolia): `0x4200000000000000000000000000000000000010`
- Fungsi: `depositETHTo(address _to, uint32 _minGasLimit, bytes _extraData)`
  payable, `_minGasLimit` = 200.000 (`RECEIVE_DEFAULT_GAS_LIMIT`).
  Alternatif yang juga didukung spec: kirim ETH langsung ke kontrak bridge
  (`receive()` — hanya untuk EOA, deposit ke alamat pengirim di L2).
- Deposit L1→L2 selesai dalam hitungan menit dalam operasi normal
  (terbatas < 1 hari menurut spec). Arah sebaliknya butuh challenge
  period ~7 hari dan TIDAK diimplementasi di sini.

**SELF — deposit langsung via OptimismPortal (2026-11-16, permintaan
user):** user mau deposit kita juga kelihatan "Funded SELF" seperti tx
creator $T0 (`from == to == wallet` di L2). Rute bridge di atas
menghasilkan deposit L2 dengan `from` = alamat L1CrossDomainMessenger
yang di-alias (`0xd45955f4…`, terverifikasi di deposit wallet #1 blok
57.194.576) — bukan wallet kita. Solusinya: panggil
`OptimismPortal.depositTransaction(_to, _value, _gasLimit, false, 0x)`
langsung, `_to = _value = jumlah`, `_gasLimit` = 200.000,
`msg.value = jumlah` — karena penandatangan adalah wallet itu sendiri
(EOA), deposit L2-nya punya `from == to == wallet`.
  - `OptimismPortal` (Sepolia): `0x49f53e41452C74589E85cA1677426Ba426459e85`
    — terverifikasi dua arah: docs Base (update 2026-11-13) DAN on-chain
    `L1CrossDomainMessenger.portal()`.
  - Simulasi `eth_call` (tanpa broadcast): `depositTransaction(wallet #1,
    0,01 ETH, 200.000, false, 0x)` dengan `msg.value == _value` SUKSES
    (tidak revert) — tidak butuh ETH ekstra untuk gas L2.
  - Hasil akhir identik dengan bridge (ETH nyampe di wallet yang sama,
    waktu finalisasi sama); yang berubah cuma label pengirim di L2.
  - Script `scripts/bridge-to-base.mjs` + `scripts/watch-funding.mjs`
    kini memakai rute portal langsung (`buildDirectDepositRequest`); rute
    bridge lama dipertahankan sebagai fallback satu baris
    (`buildDepositRequest`).

**Script siap:** `scripts/bridge-to-base.mjs` (dry-run default; `--live`
untuk broadcast). Cek yang dilakukan: chain Sepolia 11155111 (RPC
failover — `rpc.sepolia.org` sempat 522 saat dites, fallback ke
`ethereum-sepolia-rpc.publicnode.com` yang menjawab `0xaa36a7`),
saldo + cadangan gas, penerima selalu wallet sendiri.
Diverifikasi: dry-run `--amount 0.05` menolak dengan rapi —
"Insufficient Sepolia balance: 0.0 ETH" (wallet belum didanai Sepolia).
Unit test: 17/17 lulus (project + skill).

**Cara pakai (user):** kirim Sepolia ETH ke alamat wallet otomatisasi
`0xbF359a64dF4E37f0D5817a2C700e592016425501` (alamat yang sama di semua
chain EVM), beri tahu jumlahnya, lalu Plenger menjalankan
`node scripts/bridge-to-base.mjs --amount <eth> --live` dan memverifikasi
saldo Base Sepolia sesudahnya. Sisakan sedikit Sepolia ETH untuk gas.

### 6.11 Armada 20 wallet (2026-11-11)

User memutuskan skala 20 wallet (masing-masing rencananya diisi 1–2,5
Sepolia ETH, satu per satu). Yang sudah dibuat:
- `scripts/create-wallets.mjs` membuat wallet #2–#20 (19 baru; #1 tetap
  wallet awal). Key disimpan sebagai `TZERO_WALLET_02_PRIVATE_KEY` …
  `_20` di `.env` (mode 600, dicek setelah tulis), tidak pernah dicetak.
- Idempotent per slot: jalankan ulang → 0 dibuat, 19 dipakai ulang.
- `config/wallets.json` berisi 20 alamat (tanpa key) sebagai checklist
  pendanaan. Semua alamat unik (dicek di script + unit test).
- Unit test: 21/21 lulus (project + skill).

**Yang belum:** autofuel saat ini single-wallet (satu signer, satu state
harian). Untuk 20 wallet perlu ekstensi multi-wallet: loop per wallet
yang sudah terdanai, cap harian + state terpisah per wallet, dan bridge
per wallet (`scripts/bridge-to-base.mjs` perlu parameter wallet).
Parameter finansial berlaku **per wallet** — mis. rekomendasi
95 / 0,01 / 0,03 / 3 berarti maks. total 20 × 0,03 = 0,6 ETH/hari
di seluruh armada. Menunggu konfirmasi user sebelum dibangun.

### 6.12 Sweep — kumpulkan dana kembali (2026-11-11)

User bertanya apakah wallet bisa diakses untuk mengumpulkan dana kembali.
Jawabannya ya: tiap wallet punya private key di `.env` (mode 600),
dan `scripts/sweep.mjs` mengumpulkan saldo Base Sepolia semua wallet ke
satu alamat yang user tunjuk (`--to`, wajib; `--wallet N` untuk satu
wallet saja; dry-run default, `--live` untuk kirim).
- Tiap wallet mengirim (saldo − cadangan gas 2× biaya transfer 21.000
  gas); wallet yang saldonya tidak menutup gas di-skip.
- Tujuan harus alamat valid dan bukan salah satu wallet armada.
- Dry-run terverifikasi: total collectable 0,089999748 ETH (wallet #1
  0,09 ETH; #2–#20 masih 0 dan di-skip). Tidak ada yang di-broadcast.
- Gotcha: RPC publik `sepolia.base.org` melempar `25/second request
  limit` saat 20+ balance dibaca berurutan — diperbaiki dengan static
  network (tanpa deteksi chain per call), retry backoff + jitter, dan
  jeda 200 ms antar wallet.
- Sweep hanya memindah ETH antar alamat DI Base Sepolia (instan).
  Membawa kembali ke Sepolia L1 butuh withdrawal bridge dengan
  challenge period ~7 hari dan TIDAK dilakukan script ini.
- Private key tidak pernah dicetak — termasuk oleh script sweep.
  Unit test: 25/25 lulus (project + skill).

### 6.13 Funding watcher + auto-bridge (2026-11-11)

User mengisi 20 wallet berurutan (#1 → #20) dan minta Plenger mengecek
berkala lalu mem-bridge otomatis. Yang dibangun:
- `scripts/watch-funding.mjs` + `src/tzero/funding.mjs` (pure):
  baca saldo Sepolia + Base ke-20 wallet, akumulasi dana BARU per wallet
  (state `state/funding-state.json`), bridge kalau pending ≥
  `minNewFundsEth` (default 0,05 ETH) dan sisakan `gasReserveEth`
  (default 0,001 ETH) di Sepolia. Aturan di `config/funding.json`
  (`enabled:true` — disetujui user 2026-11-11; `enabled:false` membuat
  `--live` menolak). Maks 1 bridge/wallet/run; dana yang sama tidak
  pernah di-bridge dua kali (state mencatat pending, total, tx hash).
- Cron `tzero-funding-watch` tiap 15 menit (next run pertama ~09:58 WIB),
  delivery ke chat ini, lapor hanya kalau ada bridge / gagal / error.
- Dry-run baseline terverifikasi: 20 wallet terlacak, wallet #1 pending 0
  (saldo lama 0,0125 ETH dijadikan baseline, bukan dianggap dana baru),
  0 wallet bridgeable. Unit test: 29/29 lulus (project + skill).
- Urutan eksekusi berikutnya setelah dana masuk Base Sepolia: GB runner
  multi-wallet — SUDAH DIBANGUN, lihat §6.14.

### 6.14 GB runner multi-wallet (2026-11-11)

Dibangun setelah user bilang "lanjut kerja" + "eksekusinya kamu atur".
Keputusan eksekusi yang diambil Plenger: creator ROTASI round-robin antar
wallet yang terdanai; misi GB adalah misi bikinan kru sendiri (token baru
dibuat runner, lalu di-backing 5 wallet lain).
- **Pembagian tugas 20 wallet (2026-11-11 21:55 WIB, user: "bagi tugas, kamu atur aja"):** creator round-robin ke-20 wallet (`nextCreatorIndex`); **backer juga round-robin ke-20 wallet** (`selectBacker` + `state.lastBackerIndex`) — sebelumnya backer selalu wallet indeks terendah, jadi #1–#6 mengerjakan semua sementara #7–#20 menganggur. Kini tiap misi memakai 5 backer berikutnya dalam rotasi, jadi semua wallet berbagi kerja + cap crew (5/hari/wallet) tidak menumpuk di segelintir wallet. **Sniper juga muter bulat ke-20 wallet** (2026-11-11 22:00 WIB, user: "harusnya semuanya muter bulat dong"): tiap beli sniper memakai wallet terdanai berikutnya (`nextSniperWalletIndex` + `state.lastSniperWalletIndex`, tersimpan melewati pergantian hari UTC); posisi mencatat `walletIndex`-nya sendiri dan exit jual dari wallet yang membeli (posisi lama DON/CLO/JLT tetap #1 — tidak berubah). Loss guard 5% harian diukur dari saldo wallet yang akan membeli berikutnya; kuota beli harian DIHAPUS 2026-11-11 23:52 WIB (user: gada kuota, jalan 24/7 sampai TGE — `maxBuysPerDayUtc: null`). HYPE tetap di #1 (satu posisi tunggal, bukan tugas berulang); fill wallet = backer dengan sisa allowance fuel terbanyak (`selectFillWallet`).
- Modul: `src/tzero/gb.mjs` (pure: `computeSchedule` backer renggang 30
  menit, fill paling cepat = backer terakhir + 60 menit hold; `dueActions`;
  `canBack`/`selectBacker`/`selectFillWallet` dengan cap crew 5/hari dan
  fuel 1 ETH/hari per wallet; creator tidak boleh back misi sendiri = 0
  poin; `estimatePoints` 500 creator + 150/backer + 1000/ETH fuel;
  `nextCreatorIndex` round-robin) + `config/gb.json` (enabled:false =
  dry-run; fill hanya jika progress on-chain ≥90% DAN gate momentum
  luar lolos (lihat fill gate di bawah) dan budget fill ≤0,2
  ETH, dicicil ≤0,1 ETH/tick; sell mulai fill +70 menit).
- Jual: posisi dijual per wallet lewat router TzeroSwap
  (`swapExactTokensForNative`, path [token, WETH]) — builder baru
  `buildRouterSellRequest` di `src/tzero/writes.mjs`, approve router dulu
  bila allowance kurang. Jual di kurva pre-liftoff tetap pakai
  `buildSellRequest`.
- **KOREKSI PENTING 2026-11-11 (saat jual ChiCat pertama gagal):**
  `router.getAmountsOut` **REVERT untuk semua token, termasuk $T0**.
  Penyebab: router dibangun dengan asumsi
  `factory.getPair(tokenA, tokenB)` standar Uniswap, tetapi factory
  TzeroSwap hanya punya `getPair(token)` SATU argumen (terverifikasi:
  `factory.getPair(CHICAT)` → pair `0x74EDBb3b86f4E6e7aF1180AaE621C7A35DF05069`;
  pemanggilan 2-arg revert tanpa data). Pair CHICAT/WETH ada dan likuid
  (reserves 0,3308 WETH / 166,7 jt CHICAT). Quote jual sekarang dibaca
  langsung dari reserves pair (`getPairAddress` + `quoteSellFromReserves`
  + `amountOutForReserves` di `src/tzero/chain.mjs`, rumus
  constant-product fee 0,3%; fee 0,3% tervalidasi live — hasil jual #2
  ~0,120 ETH vs quote 0,121). `getAmountsOut` lama dipertahankan di
  `chain.mjs` hanya sebagai referensi (jangan dipakai untuk jual).
  Tick juga kini mengisolasi kegagalan per misi (try/catch) — satu misi
  gagal tidak boleh memblokir misi lain.
- Runner: `scripts/gb-runner.mjs` — `start --name N --symbol S --uri
  https://... [--creator N] [--live]` (buat misi; fee creation dibaca
  live dari kontrak, token baru di-resolve via `tokenAt(tokenCount)`;
  menolak tanpa `--uri`) dan `tick [--live]` (backer buy via
  `quoteBuy`+slippage, fill dicicil, sell per posisi, state
  `state/gb.json` + `state/positions.json`; daily caps UTC; live butuh
  enabled:true DAN --live; dry-run tidak broadcast dan tidak menulis
  state). Butuh minimal 6 wallet terdanai (1 creator + 5 backer).
- **Auto-start + maximize run 48 jam (user 2026-11-11 13:20 WIB: "atur
  aja full otomatis maximalkan, saldo boleh habis, 2x24 jam, lebih cepat
  tidak masalah"):** `scripts/gb-autostart.mjs [--live]` +
  `shouldAutoStart`/`backingStuck` di `src/tzero/gb.mjs`;
  `config/gb.json` `autoUntilMs: 1794554460000` (2026-11-13 14:21 WIB).
  Misi berikutnya dari antrean `state/gb-queue.json` dimulai bila: tidak
  ada misi yang sedang backing (atau backing-nya stuck >60 menit dari
  slot jatuh tempo), antrean tidak kosong, ≥6 wallet terdanai, kapasitas
  crew hari ini cukup untuk 5 backer lagi. Satu misi backing dalam satu
  waktu; misi baru mulai begitu misi sebelumnya selesai backing (~tiap
  2 jam). Draft token disiapkan dulu via `scripts/prepare-token.mjs
  --name N --symbol S --image <path> [--description ...]` (upload gambar
  + metadata, verifikasi GET). Bila antrean habis atau wallet terdanai
  <6, loop menunggu — jendela adalah deadline, bukan target belanja.
  Cron `tzero-gb-tick` tiap 10 menit kini menjalankan autostart + tick
  (LIVE).
- Verifikasi: unit test 39/39 lulus (project + skill) setelah auto-start
  + perbaikan sell; `tick` dry-run tanpa misi → pesan bersih; `start`
  dry-run → rencana tercetak (creator #1, fee 0,0001 ETH live, slot
  backer + earliest fill benar), tidak ada state yang ditulis; `start`
  tanpa `--uri` ditolak (exit 1).
- **FILL GATE — fill hanya bila pembeli luar kuat (2026-11-11, disetujui
  user 21:28 WIB setelah MoonPanda rugi ~0,124 ETH):** MoonPanda
  di-fill 0,1 ETH di progress ~90% padahal minat beli luarnya tipis
  (total beli luar ke token itu cuma 0,0362 ETH) — fill membeli sedikit
  token dengan harga mahal dan hasil jual tidak menutup belanja.
  ChiCat/ChiDog lulus sendiri TANPA fill dan hasilnya lebih bagus.
  Aturan baru (policy profit yang sudah didelegasikan user, kini
  ditegakkan di kode): fill HANYA bila ada momentum beli luar yang
  kuat, diukur dari `GET /api/missions/{token}/trades` (newest-first,
  timestamp detik) sejak backer terakhir beli — jendela dimulai saat
  backer terakhir beli, karena setelah itu hanya beli luar yang bisa
  menggerakkan progress sampai fill terjadi. Kuat = SEMUA terpenuhi:
  (1) volume beli luar ≥ `fill.minOutsideBuyEth` **0,02 ETH**,
  (2) beli luar menggerakkan progress ≥ `fill.minOutsideRiseBps`
  **500 bps** (dihitung dari jumlah `tokenAmount` beli luar /
  793,1 jt × 10000), (3) beli luar terakhir dalam
  `fill.momentumRecencyMin` **30 menit** terakhir. Trade dari 20 wallet
  armada dikecualikan (creator/backer/fill wallet); wallet jaga user
  BUKAN wallet armada, jadi tradenya dihitung sebagai momentum luar —
  itu inflow nyata ke pool, sama seperti pembeli lain. Bila gate tidak
  lolos, fill di-skip dan misi menunggu liftoff alami (runner sudah
  menangani itu: `curve.graduated` → status `filled`, fill dilewati,
  jual mulai +70 menit). Bila lookup trades gagal, fill DITUNDA ke tick
  berikutnya (fail-closed — gagal baca tidak pernah mengesahkan fill).
  Config di `config/gb.json` (`fill.requireOutsideMomentum:true`;
  set false untuk menonaktifkan gate). Implementasi:
  `outsideMomentum()` murni di `src/tzero/gb.mjs` + gate di cabang fill
  `scripts/gb-runner.mjs` (fetch trades paginasi, maks 3 halaman).
  Tes regresi: angka MoonPanda (~0,03 ETH / ~250 bps) DITOLAK gate —
  fill itu tidak akan terjadi lagi. Unit test kini 60/60 lulus
  (53 lama + 7 baru: gate lolos, gate tolak saat hanya beli sendiri,
  gate tolak saat volume tipis, gate tolak saat momentum basi,
  regresi MoonPanda, gate nonaktif, liftoff alami tanpa fill).
  Catatan: misi yang menunggu liftoff alami tetap berstatus `backing`
  dan menahan auto-start misi berikutnya (perilaku lama, bukan baru) —
  **WAIT TIMEOUT (2026-11-11, delegasi user "kamu atur aja bagaimana
  bagusnya"):** misi yang SUDAH lengkap 5 backer dan sudah lewat
  `earliestFillMs` (slot backer terakhir + 60 menit hold) selama
  `backingWaitTimeoutMin` **240 menit** tanpa lulus, berhenti menahan
  auto-start — misi berikutnya boleh mulai sementara misi lama tetap
  menunggu di state. Tick tetap memproses misi lama setiap run (semua
  misi aktif di-tick; saat ia akhirnya lulus, `curve.graduated` →
  status `filled` dan jual dijadwalkan seperti biasa — jual MoonPanda
  yang jalan saat TurboFrog backing membuktikan jalur ini). Timeout
  hanya mencabut blokir auto-start, tidak pernah membatalkan misi.
  Misi yang masih punya slot backer kosong TIDAK kena timeout ini
  (itu urusan `backingStuck` >60 menit dari slot jatuh tempo).
  Anchor timeout adalah `earliestFillMs` dari jadwal — deterministik
  dari waktu pembuatan misi, tanpa state baru (bukan waktu beli backer
  terakhir yang sebenarnya). Set `backingWaitTimeoutMin: 0` untuk
  menonaktifkan. Implementasi: `backingWaitTimedOut()` murni di
  `src/tzero/gb.mjs` + filter di `shouldAutoStart`; config
  `config/gb.json`. Unit test kini 72/72 lulus (66 lama + 6 baru:
  blokir sebelum timeout, lepas setelah timeout, misi setengah backing
  tidak kena timeout, jual tetap terjadwal saat misi lama akhirnya
  lulus, default 240 menit, nonaktif saat 0).

### 6.15 Token GB pertama: ChiCat / CHICAT (2026-11-11)

User mendelegasikan pilihan token ke Plenger ("aturkan yang potensi
hype"). Yang dipilih: **ChiCat (CHICAT)** — kucing oranye berkacamata
hitam, satu kaki terangkat. Alasan: meta kucing sedang panas di Tzero
(ELONCAT king 97,32% saat dipilih); nama tidak ada di 40 item feed
terakhir (nama/ticker tidak unik di Tzero, jadi ini cek seperlunya,
bukan jaminan). Gambar dibuat (512×512 PNG,
`assets/media-generation-chicat-token-0-….png`) lalu diunggah:
- `POST /api/image-upload` → 200, URL Vercel Blob (sudah terverifikasi
  sebelumnya, terkonfirmasi lagi).
- `POST /api/metadata-upload` → **200 pertama kali** (jalur sukses yang
  sebelumnya hanya terverifikasi sebagian): body `{name, symbol, image,
  description, website, x, telegram}` → `{url}` metadata JSON; isi JSON
  terverifikasi lewat GET, URL gambar HEAD 200.
- Metadata URI:
  `https://omk2yjrgzizuemli.public.blob.vercel-storage.com/missions/chicat-7gZdxE36Qbdyjrhh4esXpFjANm1OcZ.json`
- Draft misi tersimpan di `state/first-mission.json` (status: ready).
  **LAUNCHED LIVE 2026-11-11 11:02 WIB** (user: "Ya approve"): token
  `0x52dd6e003b73732be9e3D6C0ACfC4bcdD59DcfDE` (mission
  `gb-1794369748768`, tokenIndex 6605), creator wallet #1, create tx
  `0xc33c5b2f044b21da7630092148215dcad762f5a9a18d9e16446ef1282c8499fd`
  (fee 0,0001 ETH). `config/gb.json` enabled:true; cron `tzero-gb-tick`
  jadi LIVE tiap 10 menit. Backer slot 0 langsung dieksekusi: wallet #2
  beli 0,01 ETH (tx
  `0x0f4d7e8e1af27167525a0b862353fe5e2e9dfbd6d716226e52b8d5607a91c959`).
  Slot backer berikutnya (WIB): 11:32, 12:02, 12:32, 13:02; fill paling
  cepat 14:02 WIB; jual mulai fill +70 menit. API
  `/api/missions/{token}` sempat 404 sesaat setelah launch (indexer lag,
  wajar untuk misi baru). Estimasi ~1.300 poin bila liftoff dengan 5
  backer.
- **Hasil akhir:** liftoff on-chain 13:13 WIB (graduated sendiri, fill
  dilewati). Kelima backer selesai (tx di `state/gb.json`). **SELESAI
  ~14:37 WIB — semua posisi terjual** lewat router (tx: #2
  `0x715697bd…`, #3 `0x37e99956…`, #4 `0x9777aa9b…`, #5 `0x26f3b47c…`,
  #6 `0x059fa51d…`). Hasil jual (delta saldo, bersih gas): #2 ~0,120
  ETH, #3 ~0,0155, #4 ~0,0093, #5 ~0,0070, #6 ~0,0042 — total ~0,156
  ETH dari belanja 0,05 ETH (untung bersih ~+0,10 ETH). Slot awal jauh
  lebih menguntungkan (#2 beli di progress ~5% = 96,6 jt token; #6 hanya
  7,7 jt). Poin terverifikasi live 14:07 WIB (provisional): #1 500
  (liftoff, ELIGIBLE), #2 160 (crew 150 + fuel 10); total misi ~1.300.

### 6.16 Maximize run 48 jam + misi kedua: ChiDog (2026-11-11)

User 13:20 WIB: "atur aja full otomatis maximalkan, saldo boleh habis,
2x24 jam, lebih cepat tidak masalah" → loop auto-start aktif s.d.
2026-11-13 14:21 WIB (lihat §6.14). Antrean awal 4 token (gambar dibuat
+ upload image/metadata terverifikasi): ChiDog (CHIDOG), MoonPanda
(MPANDA), TurboFrog (TFROG), GoldenHamster (GHAM).
- **ChiDog dibuat live 14:31 WIB** (auto-start pertama): token
  `0x6946A22996980d3B374986B31a74a4Db25CB7f40`, creator wallet #2,
  create tx `0xac3bd1293ec65dd101928558fad39dda040fb857abb151974a8c8bb3104ee0e8`.
  Slot 0 backer #1 beli 0,01 ETH (tx
  `0x3ab6b5f159d0b0a20c4de10fc851b73228e83fdd14e7f7990bc7777c1dc6b68b`).
  Slot (WIB): 14:25, 14:55, 15:25, 15:55, 16:25; earliest fill 17:25
  WIB. Antrean tersisa 3 (MPANDA, TFROG, GHAM) — cukup ~8 jam start,
  perlu top-up sebelum ~20:30 WIB.
- **backerEth 0,01 → 0,03 (2026-11-11 ~14:43 WIB, user: "lanjut
  maximalkan"):** berlaku mulai slot 1 ChiDog (14:55 WIB); slot 0 sudah
  beli 0,01. Alasan: crew +150 flat di ≥0,01 ETH, hanya fuel yang
  berskala (5×0,03 = 0,15 ETH total, masih jauh di bawah ambang lulus
  ~0,28 ETH); 0,05 tidak direkomendasikan (5×0,05 = 0,25, terlalu mepet
  ambang — misi bisa lulus sebelum backer ke-5). Estimasi per misi kini
  1.400 poin (500 + 750 + 150 fuel).

### 6.17 Sniper + market-maker monitor (2026-11-11)

User 17:36 WIB: sniper token baru orang lain (jangan jadi exit liquidity)
+ urus token sendiri sebagai market maker, tetap hitung untung-rugi.
Ukuran sniper diputuskan 17:41 WIB (delegasi: "kamu atur saja bagaimana
bagusnya"): **0,01 ETH/token, maks 3/hari** — minimum yang membuka crew
+150 bila misi yang di-snipe liftoff (160 poin/token: 150 crew + 10 fuel);
fuel pasti di ukuran ini; eksposur maks 0,03 ETH/hari; 0,03 ETH/token
hanya menambah 20 fuel poin sambil melipatgandakan risiko. Ukuran awal
0,00009 ETH ("iseng iseng") DIBATALKAN — di bawah 0,0005 ETH beli
mendapat 0 poin dan untungnya debu.

**SNIPER v2 (2026-11-11 23:25 WIB, user-approved setelah diskusi strategi
guard wallet): ukuran 0,05 ETH, entry progress <30% (jackpot <5%),
exit 75-80%.** Matematika kurva (terverifikasi): beli 0,05 di 5% →
progress jadi ~47% (beli sendiri yang mendorong), keluar di 80% →
~2,09x; masuk 10% → 2,02x di 80%; masuk 20% → 1,85x; masuk 30% →
1,68x (keluar 75%: 1,76x / 1,61x / 1,45x). Filter baru:
`maxHolderShareBps: 3000` — tidak ada satu holder pun boleh pegang
≥30% token terjual (dihitung dari trade list; butuh holder base
terdistribusi, efektif ≥4 pembeli — BERRY gagal di 61%). Exit baru:
`progressExitBps: 7500` — jual 100% sisa di kurva saat progress
≥75% (`progress-exit-curve` di `exitActionsFor`; hanya pre-graduation,
posisi graduated tetap ikut jadwal liftoff). Eksposur maks 0,15
ETH/hari; guard rugi 5% tetap (akan stop lebih cepat di ukuran ini).
Fuel 50 poin per beli 0,05 bila ditahan 60 menit. **Bukti live
pertama (menit setelah v2 aktif): CLO (77,14%) kena progress-exit,
sisanya terjual 0,01088 ETH — CLO TUTUP +0,00921 ETH.**

**CAVEAT: crew +150 untuk misi LUAR (non-GB) BELUM TERVERIFIKASI** —
aturan poin tercatat dalam konteks GB. Verifikasi: setelah misi yang
di-snipe pertama liftoff, cek `node scripts/sniper.mjs points` (GET
`/api/points/{sniper wallet}`): +160 poin (150 crew + 10 fuel @ 0,01 ETH)
= crew berlaku untuk misi luar; +10 poin saja = crew TIDAK berlaku.
Saat dicek 2026-11-11 ~17:45 WIB, endpoint mengembalikan
`{status: "warming", progress: 0.99, provisional: true}` untuk wallet #1
— belum ada total poin; baseline perlu dicek ulang setelah API warm.

- **Deteksi sniper — GET /api/feed (terverifikasi, §1.2 #3):**
  `{items[40]}` trade/liftoff `{key, kind: buy|sell|liftoff, missionId,
  token, symbol, actor, nativeAmount, timestamp (detik), txHash}`.
  Feed bersifat trade feed (bukan daftar misi baru): token baru ketahuan
  dari trade pertamanya. `src/tzero/sniper.mjs` melacak first-seen per
  token di `state/sniper.json`. Kandidat bila: pertama terlihat <10 menit
  lalu DAN progress on-chain <2000 bps (cek ulang on-chain wajib — API
  bisa tertinggal) DAN ≥2 pembeli berbeda (distinct `actor` dari feed,
  fallback GET `/api/missions/{token}/trades` field `trader`) DAN bukan
- **Deteksi cadangan on-chain (user, 2026-11-16 — API feed/indexer
  MACET ~8 jam, sniper buta):** Launchpad (Sourcify exact_match)
  meng-emit `TokenCreated(address token, address creator, uint256 id,
  string name, string symbol, string uri)` dan `Trade(address token,
  address trader, bool isBuy, uint256 nativeAmount, uint256 tokenAmount,
  uint256 fee, uint256 vNative, uint256 vToken)` (token + trader
  indexed). `scripts/sniper.mjs` kini juga merge TokenCreated events
  (watermark `state.lastCreatedBlock`, init latest−600 blok) ke
  first-seen, dan bila lookup trade API gagal, trade diambil dari Trade
  events (`getOnChainTrades`, bentuk sama seperti API) — jadi deteksi +
  evaluasi kandidat + exit no-trade/anomaly tetap jalan walau API mati.
  Terverifikasi live 2026-11-16: `tokenCount()` 19.186 vs API 18.392
  (indexer ketinggalan ~794 misi); token terbaru 404 di mission API.
  Pure: `createdTokensFromLogs` / `tradesFromTradeLogs` /
  `firstSeenFromCreatedTokens` di `src/tzero/chain.mjs` +
  `src/tzero/sniper.mjs`; tes di `tests/tzero.test.mjs` (5 tes baru).
- **Batas progress dilonggarkan 2026-11-11 21:13 WIB** (delegasi profit): `maxProgressBps` 2000 → **5000** — token segar melesat ke 85–95% dalam hitungan menit, jadi cap 20% tidak pernah dapat apa-apa. Poin tetap sama (160 bila liftoff) di progress beli berapa pun; filter 2 pembeli + umur 10 menit tetap jalan. Pembelian pertama: DON 21:13 WIB (0,01 ETH → 49.023.088 DON, 4024 bps, 5 pembeli), lalu CLO 21:19 WIB, JLT 21:25 WIB — cap harian 3/3 tercapai.
- **Daily loss guard 2026-11-11 21:33 WIB** (user: "risk lose 5% harian"): `config.maxDailyLossBps: 500` — bila rugi terealisasi hari itu (posisi TERTUTUP yang dibeli hari itu, UTC) mencapai 5% dari saldo wallet sniper #1 (~0,125 ETH pada saldo ~2,5 ETH), scan berhenti membeli sampai besok; exit/jual tetap jalan. Posisi terbuka (unrealized) tidak dihitung. Pure: `dailyRealizedNetWei` + `dailyLossLimitReached` di `src/tzero/sniper.mjs`; tes di `tests/sniper-guard.test.mjs` (6 tes). Risiko berjalan maks 0,03 ETH/hari (~1,2% saldo #1) — jauh di dalam batas 5%. Profit per posisi diverifikasi saat posisi ditutup (tx hash + delta saldo) dan dilaporkan.
- **Bugfix 2026-11-11 20:38 WIB:** scan terjadwal pertama abort karena `curve()` revert tanpa data untuk token baru ALICE (RPC belum mengindeks). Loop cek kandidat kini try/catch per kandidat (skip-dan-lanjut).
  $T0 DAN bukan token GB sendiri (dari `state/gb.json` + `state/gb-queue.json`)
  DAN belum pernah dibeli DAN jatah harian <3. Dry-run scan pertama
  (2026-11-11 ~17:44 WIB): 40 item feed → 16 token terlacak; yang
  tertolak: 4 token hanya 1 pembeli, 1 token progress 9737 bps, 9 token
  SUDAH graduated on-chain (feed menampilkannya sebagai baru — bukti
  tambahan kenapa cek on-chain wajib). Tidak ada kandidat lolos scan itu.
- **Beli:** builder curve-buy yang sama dengan backer GB
  (`buildBuyRequest` + `quoteBuy` + `computeMinOut`, `writes.mjs`);
  wallet #1 saja; slippage 100 bps; gate live = `enabled:true` di
  `config/sniper.json` DAN `--live`; satu beli per token selamanya.
- **PROFIT-FIRST exits 2026-11-11 21:45 WIB** (user: sniper untuk profit — jual demi profit, jangan kejar poin di sini; poin dari GB): tiap scan, nilai jual posisi dihitung dari quote (`quoteSell` di kurva, `quoteSellFromReserves` bila graduated; quote gagal = profit check dilewati scan itu, exit waktu tetap jalan). **Take-profit:** nilai ≥ +50% di atas biaya beli (buyEth + gas) → jual 50% sisa (`takeProfitBps: 5000`, `takeProfitFractionBps: 5000`); hanya sekali per posisi (dijaga `soldBps === 0`, tidak re-trigger). **Stop-loss:** nilai ≤ -30% di bawah biaya SISA → jual 100% sisa (`stopLossBps: 3000`; berlaku juga untuk posisi graduated yang sedang menunggu sisa 50%-nya). Pure: `exitActionsFor` + `PROFIT_EXITS` di `src/tzero/sniper.mjs`; runner menghitung quote per posisi dan mengeksekusi lewat jalur jual yang sudah ada (kurva: approve launchpad dulu bila kurang + `buildSellRequest`; router: `buildRouterSellRequest` + quote reserves); dry-run hanya log "would take-profit-curve / stop-loss-*". Hold fuel 60 menit TIDAK PERNAH menahan jual. Tes di `tests/sniper-exits.test.mjs` (14 tes). Verifikasi dry-run 21:45 WIB: **DON sudah di take-profit** (nilai jual 0,02756 ETH vs biaya 0,0100008 ETH, +175%) — scan live berikutnya akan jual 50% DON di kurva; CLO/JLT belum memicu apa-apa.
- **Exit backstop (dijalankan tiap scan, `exitActionsFor` di `src/tzero/sniper.mjs`):**
  jual 50% saat graduated via router (`buildRouterSellRequest` + quote
  dari reserves — `getAmountsOut` revert, lihat §6.14); sisa 50% di
  graduation+2 jam; bila TIDAK graduated dalam 4 jam sejak beli, jual
  100% balik di kurva (`buildSellRequest` + `quoteSell`); force-sell
  sisa di graduation+6 jam. Posisi snipe TIDAK PERNAH dipegang lewat
  graduation+6 jam. P&L per posisi: biaya beli (incl. gas receipt) vs
  hasil jual (delta saldo + gas); ringkasan di output scan.
- **Curve sell + approval — ASUMSI BELUM TERVERIFIKASI:** apakah
  `launchpad.sell` menarik token via `transferFrom` (butuh approve)
  tidak tercatat di docs/bundle. Runner memakai pola defensif yang sama
  dengan jual router GB: cek allowance ke launchpad, approve dulu bila
  kurang. Bila ternyata sell tidak butuh approval, approve itu hanya
  satu tx ekstra kecil.
- **MM monitor — read-only, TIDAK ADA kode transaksi** (`src/tzero/mm.mjs`
  + `scripts/mm.mjs watch`): watchlist = semua misi di `state/gb.json`
  (ChiCat, ChiDog, MoonPanda, + misi berikutnya). Per token: GET
  `/api/missions/{token}/trades` (hitung trade 1 jam terakhir) + GET
  `/api/missions/{token}/candles?interval=1h` (high/low 1 jam).
  Sinyal: dip ≥10% di bawah high 1 jam → would-buy; rally ≥10% di atas
  low 1 jam → would-sell; <5 trade/jam → MM paused; tanpa trade 2 jam →
  MM stopped untuk token itu; tanpa candle → no-data. Sinyal dicatat di
  `state/mm.json`. Watch pertama (2026-11-11 ~17:44 WIB): ketiga token
  **paused** — ChiCat 1 trade/jam, ChiDog 4/jam, MoonPanda 2/jam
  (konsisten dengan cek volume 17:36 WIB: 2/4/2 per jam). Live MM trading
  BELUM dibangun — butuh persetujuan user dulu.
- **MM genuine-buying rule (2026-11-12, user delegasi "sesuai sarannya
  aja"):** dip saja BUKAN buy. Setiap token graduated duduk ~96% di bawah
  high-nya (high 1 jam = harga puncak graduation — kurva bonding identik
  untuk semua token, jadi harga puncaknya pun identik; candle awal TFROG
  dan ANT bahkan persis sama) dengan last close TEPAT di low (rally 0%)
  dan tidak ada buyer sama sekali — sinyal would-buy lama bunyi terus
  untuk token mati. Aturan baru (`recoveryPct: 10`, `nearHighPct: 10`,
  candle hijau): would-buy butuh dip ≥10% DAN pulih ≥10% dari low DAN
  candle 1 jam terakhir hijau (close > open — buyer aktif SEKARANG, bukan
  jam lalu); would-sell butuh rally ≥10% DAN last close masih ≤10% dari
  high (rally masih utuh, bukan yang sudah ambruk balik). Verifikasi live
  2026-11-12 ~09:1x WIB: TFROG/ANT yang tadinya would-buy jadi **hold**
  (dip 95,7%/95,9%, recovery 0%, candle tidak hijau); CHIRAB juga hold
  (recovery 144,7% dari low lama tapi candle tidak hijau — rally basi);
  CHIOWL would-sell asli (rally 301%, dip 0% — di high). `npm test`
  114/114 (1 tes baru). MM tetap READ-ONLY — tidak ada transaksi.
- **File baru:** `src/tzero/sniper.mjs`, `src/tzero/mm.mjs`,
  `scripts/sniper.mjs` (`scan [--live]`, `points`),
  `scripts/mm.mjs` (`watch`), `config/sniper.json` (v2 2026-11-11 23:25 WIB:
  `enabled:true`, `buyEth: "0.05"`, `maxBuysPerDayUtc: 3`,
  `maxProgressBps: 3000`, `maxHolderShareBps: 3000`,
  `progressExitBps: 7500`, `maxAgeMin: 10`, `minDistinctBuyers: 2`,
  `sniperWallet: 1` (anchor rotasi), `slippageBps: 100`,
  `gasReserveEth: "0.002"`, `maxDailyLossBps: 500`,
  `takeProfitBps: 5000`, `takeProfitFractionBps: 5000`, `stopLossBps: 3000`).
  **TANPA KUOTA HARIAN sejak 2026-11-11 23:52 WIB (user: "siapa yang kasih
  kuota? kan ini gada kuota kita jalan 24/7 ya realtime kerja teros gak
  pernah berhenti sampai TGE"):** `maxBuysPerDayUtc: null` — null = tidak
  ada cap (`validateSniperConfig` menerima null; `isCandidate` + loop
  runner skip cek cap bila null; log "LIVE scan complete" mencetak
  "(no daily cap)"). Satu-satunya rem beli baru kini **daily loss guard
  5%** (rugi terealisasi hari itu vs saldo wallet pembeli berikutnya) +
  filter kandidat + ukuran 0,05 ETH/beli. Tes null-cap di
  `tests/tzero.test.mjs` (validator terima null/undefined, tolak 0/2,5;
  `isCandidate` lolos dengan buysTodayCount 99 saat cap null). Dry-run
  verifikasi 23:52 WIB: kandidat $TZROP (progress 9 bps, 2 pembeli, max
  holder 0,44%) lolos semua filter v2 dan "would buy 0,05 ETH wallet #1"
  — tanpa lagi pesan "daily buy cap reached". Cron `tzero-sniper-scan`
  body diperbarui mengikuti aturan ini (v2 + tanpa kuota + rotasi 20
  wallet), jadwal 1 menit tidak berubah.
- **No-trade exit 30 menit (user 2026-11-12 00:37 WIB):** `noTradeExitMin: 30`
  — bila tidak ada transaksi setelah beli kita selama 30 menit, jual 100%
  kembali ke kurva, berapa pun P&L-nya ("tidak masalah kita rugi fee...
  daripada sangkut"). Pure: `exitActionsFor` rule `no-trade-curve`
  (`opts.lastTradeMs`, undefined = lookup gagal → rule dilewati);
  runner menghitungnya via `lastTradeMsExcludingBuy` (trade terbaru
  selain buy kita sendiri, timestamp API dalam detik → ms). BUKTI LIVE:
  TZROP/PDA/OIYM ditutup otomatis ~00:39 WIB, masing-masing net
  −0,000997 ETH (rugi fee saja, bukan sangkut).
- **Holder-sell rule + anomaly exit + wallet tagging (user 2026-11-12
  00:36 WIB, dianalisa + diputuskan Chi):** `maxSellFracBps: 2000` (20% —
  titik tengah range 15–25% user; analisa 8 token snipe + BERRY:
  sell-fraction saat entry bersifat biner 0% atau 100%, jadi ambang
  berapa pun dalam range berperilaku sama). Pure:
  `maxSellFracBps({ trades, minBoughtShareBps: 1000 })` — holder
  signifikan = bought share ≥10%; dust flipper diabaikan. Entry: kandidat
  ditolak bila holder signifikan sudah jual >20% dari belinya sendiri.
  Exit: `anomaly-sell-curve` 100% bila hal yang sama terjadi saat posisi
  terbuka (runner menghitung dari trade list yang sama dengan no-trade
  check). Wallet pemicu dicatat di `state.flaggedWallets` (INFORMATIF
  SAJA — bukan blacklist lintas token; wallet jaga user 0x004218a3…
  adalah flipper awal paling sering, dan itu benar: ia beli awal lalu
  keluar cepat — aturan ini mendeteksinya per token). BUKTI LIVE
  00:43 WIB: anomaly exit menutup JLT (sisa separuh 0,00799 ETH, total
  posisi +0,00581) dan COMIC (−0,001); 2 exit anomali lain (DURIAN,
  CONB) sempat revert sekali lalu berhasil di-retry scan berikutnya
  (−0,001 masing-masing; kemungkinan slippage 1% terlalu ketat saat
  harga bergerak dalam dump — belum diubah, butuh keputusan user).
  Aturan ini akan MEMBLOKIR 5 dari 8 entry v2 (JLT/TZROP/PDA/OIYM/COMIC
  — holder dominan sudah keluar 100% sebelum kita masuk) dan MELOLOSKAN
  kedua pemenang (DON/CLO, 0%) + DURIAN.
- **GB-pattern entry (user 2026-11-12 00:40 WIB: "ganggu GB orang dengan
  early sniper"):** `gbPatternSingleBuyer: true`,
  `gbPatternBuyEthMin/Max: "0.01"/"0.05"` — token dengan SATU pembeli
  yang total belinya berukuran GB (slot-0) dan BUKAN creator (dicek via
  `getMission`, fail-closed) lolos sebagai kandidat meski gagal
  minDistinctBuyers: 2 (token GB di 10 menit pertama memang hanya punya
  slot-0). Holder-share check dilewati untuk pola ini (100% by
  construction); holder-sell check tetap berlaku. Mekanisme: beli awal
  0,05 kita mendorong progress (0,05 di ~20% → ~54%) sehingga backer
  GB berikutnya beli lebih mahal + timeline mereka terkompresi (risiko
  hold 60 menit mereka gagal → poin hangus); buy terjadwal mereka
  menjadi exit liquidity kita ke 75%. Downside dibatasi no-trade exit
  30 menit (~−0,001 ETH bila kru tidak lanjut). BUKTI LIVE 00:43 WIB:
  **$MUSE dibeli sebagai kandidat GB-pattern** (1 pembeli, wallet #7,
  0,05 ETH, progress 2328 bps) — masih terbuka. Pure:
  `gbPatternBuy({ trades, minEthWei, maxEthWei })`.
  `state/sniper.json` + `state/mm.json` (dibuat saat dry-run pertama).
  Tes: 53/53 lulus (`npm test`; 39 lama + 14 baru: filter kandidat,
  jadwal exit, matematika P&L, estimasi poin, sinyal MM).
  `config/gb.json` dan `config/funding.json` TIDAK diubah; tidak ada cron
  baru (penjadwalan diserahkan ke parent).

- **OR-SERIES SIGNAL (user 2026-11-12 ~01:01 WIB: "token dengan kode OR itu sering muncul dan selalu profit cuma kita wajib early itu kayanya orang GB soalnya tiker awar sealu OR lalu angka")**: ticker `/^OR\d+$/` (OR1897672, OR1966182, OR1971531). Verified live: OR tokens filled ~7/40 recent feed items; OR1897672 returned +0.104 ETH (3x) for us; OR1966182 hit 53% progress ~4 min after creation; OR1971531 bought live by the sniper 01:03 WIB (wallet #11, 0.05 ETH) and already at 50% minutes later. Three different creators (0x3E69…, 0x40EA…, 0x1865…) — so it is a CREW of rotating wallets, not one creator; the ticker is the tell. Cross-buying fingerprint: OR1897672's creator bought 0.054 ETH of OR1966182 within ~4 min of its creation; a recurring 0.011 ETH scout buy appears in both OR tokens. Rule (live): `isOrSeriesSymbol` + `maxProgressBpsFor` — OR-series tokens get `orSeriesMaxProgressBps: 5000` (50%) instead of 3000, because they climb so fast a 1-min scan may first see one at 30-50%. Curve math: entry 40% -> 75% exit = 1.29x, entry 50% -> 75% = 1.12x; stall downside capped by the 30-min no-trade exit (~-0.001 ETH). All other filters still apply. Caveat: small sample (3 OR tokens observed closely) — a heuristic, not a guarantee; exits still protect us if the pattern fades.

- **OR-CREW WATCH (user 2026-11-12 ~02:20 WIB: 3 wallets that own / often create OR-ticker tokens — 0x6b32E432c8fa93aCC7157643caB5a2B71169c442 (#1), 0x1865686544079c328A41dDaC3DFA393429DC2d74 (#2), 0x359cbca5652B81fA554AF07D198f253dd5819792 (#3))**: verified live — #2 created OR1971531 (our +0.108 ETH win) AND OR1806567 (already graduated 100%); #1/#3 user-verified, not seen in the small feed window checked (feed holds only ~40 items, neither was trading in that minute) — the watch confirms them live at zero cost when it never fires. Rule (live): `watchCreators` in config/sniper.json + `isWatchedCreator` / `isCrewToken` — a candidate counts as crew when its symbol is OR-series OR a watched wallet is among its early traders (mission trades) / feed actors; crew tokens get `orSeriesMaxProgressBps` 5000 (50%) even if the crew changes tickers, and are caught via cross-buys, not just creations. Logged `[OR-CREW]`. Tests 108/108, dry-run clean. OR numbers keep increasing (1806567 -> 1897672 -> 1966182 -> 1971531) — the regex + wallet watch cover the next ones automatically. Literal scan speed is still 1 min (scan takes 10-55s, run lock prevents overlap); the crew cap is what keeps late-seen crew tokens enterable. Next step if earlier is wanted: a lightweight ~20s feed-only watcher that pre-records first-seen (buying stays in the 1-min scan).

- **PARALLEL GB MISSIONS x3 (user 2026-11-12 ~02:54 WIB: "1 misi 6 wallet, jadi bisa jalan 3 misi 6x3=18 sisa 2 bisa diputar, semuanya jalan tidak bengong")**: `maxConcurrentBacking: 3` in config/gb.json — up to 3 missions back at once, each with 6 DISTINCT wallets (1 creator + 5 backers); `busyWalletIndices` (creator/backer of any created/backing mission) is excluded from creator AND backer picks, in autostart, start, and tick (the tick grows the busy set as buys land in the same run). `shouldAutoStart` allows a start while backing < 3 (stuck/timed-out missions do not count); the funded gate now counts FREE funded wallets (>=6). Points per mission unchanged (~1,400); 3 parallel = ~4,200 points per ~2h round. First live effect: Anthropic + GoldenHamster start on the next tick (TFROG still backing counts as 1 < 3), creators #5/#6, first backers #7/#8; 3rd slot opens when TFROG times out (~03:13 WIB) or graduates. Tests 111/111.

- **BLOCKED TRADERS (user 2026-11-12 ~03:01 WIB: "wallet jaga jangan sampai sniff token yang sama")**: `blockedTraders` in config/sniper.json — any candidate whose trade history includes a buy OR sell by a blocked wallet is rejected, so the two snipers never buy the same token. Fleet sniper: blockedTraders = [guard wallet 0x004218a3...]; guard-wallet server sniper (mirror): blockedTraders = the 20 fleet wallets (also covers our GB tokens, which the server can't know from its own empty gb.json). Pure helper `blockedTrader(trades, blockedTraders)` in src/tzero/sniper.mjs + validator entry; runner check sits after the holder-sell check (missionTrades always fetched by then). Server package re-synced with the same code (it was also missing the OR-crew watch). Tests 112/112.

- **FEED WATCHER (user 2026-11-12 ~03:19 WIB: "kenapa gak cari lagi, sapa tahu dapat lumbung lagi")**: scripts/feed-watch.mjs + cron tzero-feed-watch every 1 min (run loops ~50s, polls /api/feed every 20s). Why: OR2052871 was created 01:08 WIB and graduated before the 1-min scan cycle caught it in the buy window (OR tokens hit 50%+ in ~4 min). The watcher triggers an immediate `sniper.mjs scan --live` the moment a fresh HOT token appears — created <180s ago (verified via getMission createdAt; the feed's 40-item window makes old tokens look fresh, YEON false-fired on the first dry-run before the anchor was added) AND shape matches: OR-series symbol, watched-crew actor, or a single GB-sized buyer (0.01-0.05 ETH). Pure helpers `isHotShape` + `isHotFreshToken` in src/tzero/sniper.mjs; dedupe in state/feed-watch.json (10 min); the scan's run lock prevents overlap/double-buy; the watcher never buys itself. Fail-closed on mission lookup failure. Dry-run verified (0 false triggers after the anchor fix). Cron next run ~03:25 WIB. Tests 113/113.
- **TELEGRAM ALERTS MODERNIZED (user 2026-11-12 ~03:2x WIB: "kurang rapi ya kalau bisa pakai api telegram terbaru")**: verified against the official changelog — the current Bot API IS 10.4 (2026-11-09); the methods we use (`getMe`, `sendMessage`) are long-stable, so "terbaru" here means the modern message options, not new methods. `sendMessage` now sends `parse_mode: 'HTML'` + `link_preview_options { is_disabled: true }` (the modern field that replaced `disable_web_page_preview`, Bot API 7.0+). Dynamic text (token symbols, mission names — user-generated on the launchpad) is escaped via new pure `escapeHtml()` — a `<` in a name would otherwise make sendMessage fail with a parse error. Monitor `formatEvent` and the sniper hooks (BOUGHT / curve sell / router sell) are now HTML with emoji prefixes, bold key numbers, `<code>` tx hashes. Offline tests: `tests/telegram.test.mjs` (escaping + hostile-name injection). Live-verified end-to-end 2026-11-12: `getMe` OK (@investhkbot), test message delivered (message_id 1630, chat 1170158500) and one formatted-format message after the upgrade. Tests 114/114.
- **GUARD ROLE CONFIG SPLIT (user 2026-11-13, wallet lists confirmed in chat): the guard-wallet server (this server, wallet 0x004218a3, the only key in its .env) now runs its own role config. New `TZERO_SNIPER_CONFIG_FILE` env override in scripts/sniper.mjs selects the config FILE NAME (default unchanged 'sniper.json' — the fleet/armada side is unaffected and keeps blockedTraders = the guard wallet). New config/sniper-guard.json: blockedTraders = the guard wallet itself (never re-enter a token this wallet already touched) + the 20 fleet/armada wallets the user listed in chat — 21 entries, all checksum-verified via ethers.isAddress; the three instant-dumpers from the 11-12 collision analysis (0x9f51…8a62 TITFR20, 0x6b50…647a ORBSW16, 0x81bd…1b69 STEDO26) are confirmed members of that armada list. watchCreators unchanged (the 7 OR-crew wallets, identical to the fleet config). Verified: validateSniperConfig passes, override proven with a missing-file dry-run (config loads empty -> validation errors), guard-config dry-run scan runs clean, tests 134/134. Guard cron now sets TZERO_SNIPER_CONFIG_FILE=sniper-guard.json. Post-mortem addendum: the two -0.050 phantom full-losses (ALPSW27, INFBE90) were caused by this server's own overlapping cron scans (old 90s lock expired mid-scan; scans run 51-426s) clobbering the shared state file — both processes' txs appear in our own sniper.log (ORBLI50 bought twice there); fixed by the rebase to main (300s lock + progress-exit gate); zero phantom losses since.
- **GUARD WALLET #2 (user 2026-11-14: "udah aku isi kok alamat walletnya 0xc5dEe37cFB2Df92A5bbe7cB6e45dd9f7Ee88B8dC ini alamat wallet jaga ke 2")**: wallet slot #2 (TZERO_WALLET_02_*) verified via listWalletSlots — key↔address match, funded 11.985 ETH → joins round-robin rotation (min ~0.112 ETH/wallet per buy max 0.10 + 0.002 reserve + gas). Added to blockedTraders on BOTH sides per the mirror rule: guard config 21→22 entries, fleet config 1→2. Commit f5fe9ef. Muse side must `git pull` for its copy to take effect.
- **MANUAL SWEEP OUTSIDE SNIPER (user 2026-11-14: "token yang aku launch atau aku beli manual lo cek dan jual aja bisa?")**: token discovery via GET /api/points/{wallet} — returns ONLY the last ~20 actions (18 unique tokens), not full history; tokens with balance >0 were $T0 (20,364, platform token) and $HYPE (88.9M, user-launched mission MSN-6976, guard wallet was largest holder). Both graduated → router sell via quoteSellFromReserves, VERIFIED first by reading pair reserves directly (T0 pair 0xb1aa51Df…: 331,692 T0 / 169.27 ETH; HYPE pair 0xdE08870A…: 5.089M / 10.84 ETH) and recomputing constant-product with 0.3% fee — did not trust the raw quote. Sold both with minOut = quote −2%: $T0 → +9.819455 ETH (tx 0x972dfc0e89a716e993b3f7e6a473ea767ae3a8346e7417ed560af7c467234d85), $HYPE → +10.150063 ETH (tx 0x6e2b6373e012f055998d610271e36904edc79b943b53084858de5144ef9ab399); ≈ +19.97 ETH total, guard wallet ≈ 20.85 ETH. Sniper positions untouched (4 open: EBXXKF, DB, QNGWM, GBTEST). Selling 88.9M HYPE = ~94.6% of the 10.84 ETH pool — HYPE pair left with ~0.6 ETH liquidity, expected when holding most of supply. Telegram route verified end-to-end (summary delivered after the 11-12..14 outage; 111 failed messages logged during the block).
- **TELEGRAM CONTROL BOT (user 2026-11-14: "sayang banget kalau cuman buat broadcast" + "menu inline & reply keyboard ya, soalnya aku gak terbiasa pakai command")**: scripts/telegram-bot.mjs — an interactive remote-control daemon for the guard server; runs under systemd (tzero-telegram-bot.service, Restart=always, RestartSec=5, WorkingDirectory=/root/tzero). Transport: getUpdates LONG POLLING (timeout 25s, allowed_updates message+callback_query) — no webhook, no public server; NOT slash commands: a persistent reply keyboard (📊 Status / 📦 Posisi Open / 💰 PnL / 👛 Wallet / ⏸ Sniper / 🧹 Sweep) plus inline keyboards (🔄 Refresh on the status card via editMessageText; 💸 sell menu listing each open position as callback_data `sell:<token>:<walletIndex>`; ⏸/▶️ pause-resume and 🧹 sweep behind inline Ya/Batal confirmations so write actions never fire on a single tap). Chat whitelist: only TELEGRAM_CHAT_ID (1170158500) is processed. On start it FLUSHES queued updates without executing them (a stale inline confirm from before a restart can never fire). Read-only handlers read state/sniper.json + RPC: status (net/realized-today PnL via summarizePnl/dailyRealizedNetWei, per-wallet balances via listWalletSlots, sniper enabled state from config/sniper-guard.json), open positions (live sell value via getCurve→quoteSell/quoteSellFromReserves + getProgressBps), PnL (3-day UTC breakdown + best/worst by received−spent), wallets. Write actions: pause/resume flips `enabled` in config/sniper-guard.json through validateSniperConfig + atomic save (tmp+rename, same pattern as Muse's fix 4d404bf) — exit logic keeps managing open positions; force-sell sells 100% of one open position via execSell (graduated→router + approve router; ungraduated→launchpad curve sell + approve launchpad; minOut 2% both paths) and records the sell into state/sniper.json with REAL accounting — nativeOutWei = wallet delta + gas, gasWei = approve(if any)+sell gas (same semantics as the sniper's sellProceeds) so the P&L ledger never records phantom zeros — then a 75s self-heal re-check re-applies the entry if a concurrent scan's save clobbered it (the lost-update class fixed upstream); sweep = the manual-sweep flow above re-used (discovery /api/points → balances → sell non-sniper tokens), behind preview + confirm. Safety: no trading-logic changes, private keys only via loadEnv, all handlers exported and smoke-tested via import (isMain guard prevents the bot starting when imported). Verified: node --check clean, 136/136 tests, live — getMe OK (@investhkbot), greeting delivered, stale update flushed, 0 errors since last restart. Known API limit (documented above): /api/points returns only the last 20 actions, so sweep discovery can miss tokens older than that window.
- **TELEGRAM BOT — sweep guards #2+#3 (user-approved 2026-11-15, commit 49567f2)**: sweepPreview/sweepExecute now (1) skip every token the sniper EVER bought (`state.positions`, any status — set recomputed at EXECUTE time too, double-guard against the preview→confirm race), (2) show "% dari pool" per token via poolSharePct (graduated → amountOut/ETH-side reserve from curve.pair + getReserves + 0.3% fee formula, same semantics as the 2026-11-14 quote verification; ungraduated → balance/curve.sold) and flag >POOL_WARN_PCT 50% as "MENGUASAI POOL" in the preview + switch the confirm button to "⚠️ Jual semua" (danger style) — WARNING ONLY, selling stays the user's conscious tap (cf. $HYPE 94.6% drain, user approved). Verified live: $GRIB slot #2 → 19% dari pool, not flagged. Smoke hooks: sweepPreview returns {text, items, dangerous}.
- **LOCAL TELEGRAM BOT-API SERVER discovered (user 2026-11-15: "lokal api ku ketinggalan 1 versi")**: /root/telegram-bot-api/build/telegram-bot-api --local --http-port=9091 --dir=/root/fomo-drama/local-api-data — the fomo-drama project's own server, SEPARATE from the Tzero bot (which calls api.telegram.org directly, always latest Bot API, no version coupling). Updating it is deferred until the user explicitly asks.
- **api.telegram.org latency blip (2026-11-15 19:22 WIB)**: getMe took ~41s and one fetch failed → daemon logged "[bot] fatal: fetch failed" and exited; systemd restarted it ("siap" again ~70s later). Self-healing worked as designed, no code change needed.
