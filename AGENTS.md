# AGENTS.md — tzero-testnet

Project root: `~/workspace/tzero-testnet/`. Standalone task project for the
Tzero Testnet (https://testnet.tzer0.fun/) — a bonding-curve launchpad that
runs on **Base Sepolia (chain 84532), not on the Zero chain**. Zero L1 is
the later mainnet. Never hardcode Zero-chain parameters.

## Conventions

- Language: Node.js ESM (`.mjs`), Node 24, one dependency: `ethers` v6
  (ABI encoding + RPC). No build step, no TypeScript.
- All HTTP uses `src/tzero/http.mjs` (`fetchWithRetry`): timeout, backoff
  with jitter, honors HTTP 429 + `Retry-After`. Never hammer an endpoint.
  Public GET polling must not be more frequent than the frontend's own
  intervals (feed 15s, home 20s, stats 30s).
- Endpoint findings live in `docs/endpoints.md` — the single source of
  truth. Mark every endpoint verified / unverified; never use an
  unverified endpoint in production code paths.
- Read-only by default. Anything that writes on-chain (`src/tzero/writes.mjs`)
  refuses to run without an explicit `confirm: true` plus a signer supplied
  by the caller, and never auto-signs. No secret, private key, seed phrase,
  bot token, or financial/trading parameter is ever committed — those come
  only from the user via environment variables (see `.env.example`).
- Faucet = external links only (`src/tzero/faucet.mjs`). Never automate a
  third-party faucet claim — DEFAULT. Scoped exception (user, 2026-11-11
  13:00 WIB): auto-claim APPROVED for ONE session only,
  `97dbd70b-181a-4620-ab8f-25733d0d06db` (wallet #5), when its mined
  balance reaches 2.5 ETH. Script `scripts/watch-faucet-session.mjs
  --claim` enforces it: it claims only when the state entry for that
  session has `autoClaim: true` (recorded in
  `state/faucet-session-state.json`) AND balance >= target AND status is
  running AND no claim recorded yet. Any other session needs a fresh
  per-session approval from the user — never generalize the approval.
  `/startSession` is never called by any script.
- **Pembagian tugas (user, 2026-11-11):** faucet diisi manual oleh user — Plenger tidak pernah menyentuh faucet. Tugas Plenger mulai dari bridge + kerja Tzero (watch-funding, autofuel/GB runner, monitor, sweep).
- Tests: `npm test` runs offline unit tests only (`node --test`). Live
  read-only checks live in `scripts/smoke.mjs` and `scripts/verify-chain.mjs`.
- **Repo (user, 2026-11-12):** `github.com/hokireceh/tzero` (private).
  Push via fine-grained PAT in `.env` (`GITHUB_TOKEN`, repo-scoped);
  credential stored in `~/.git-credentials` (mode 600). **Never commit
  `.env` or `state/`** — both are in `.gitignore`; verify with
  `git ls-files` before every push.
- **Wallet otomatisasi:** dibuat oleh `scripts/create-wallet.mjs` ke `.env`
  (mode 600). Jangan pernah mencetak, me-log, atau meng-commit private
  key — hanya alamatnya yang boleh muncul. Wallet ini testnet saja.
  `.env` dan `state/` sudah di `.gitignore`.
- **Autofuel:** dry-run adalah default. `--live` butuh `enabled: true` di
  `config/automation.json` + semua parameter finansial terisi + wallet
  terdanai. Parameter finansial tidak pernah diberi default — kekurangan
  nilai berarti penolakan, bukan tebakan.
- **Hook monitor:** `~/hooks/scripts/tzero-liftoff.sh` hanya membaca API
  publik, tanpa secret. Dry run tidak boleh menulis state
  (`HATCH_HOOK_DRY_RUN=1`).
- Before reporting work: `node --check` every changed `.mjs` file, run
  `npm test`, re-read the diff (imports, variable names, missed awaits,
  error handlers).
- **Mainnet reuse (user, 2026-11-15):** this code will likely run on Zero
  mainnet too — keep chain/contract addresses and chain-specific numbers
  in config, never baked into logic; no testnet-only assumptions in
  shared code paths.

## Gotchas learned

- `POST /api/image-upload` takes a raw file blob with `content-type` set
  to the file's MIME type — not multipart.
- Points API data is provisional (`provisional: true`); points can change.
- `GET /api/missions/{token}` 404s with `"Mission not found"`.
- **API progress can lag the chain.** A mission shown ~95% in `/api/home`
  was already graduated on-chain (progressBps 10000). Confirm liftoff
  timing with on-chain `progressBps`/`curve()` before acting.
- **API $T0 price ≠ AMM price.** From pool reserves the AMM price is
  ~0,0001389 ETH/T0 (mcap ~139.000 ETH), while the API shows mcap ~1,19
  ETH — the API likely uses the last curve price, not the live pool price.
  Open question, not yet confirmed.
- **Bundle ABI list is a merge of several contracts.** `quoteNativeForTokens`,
  `quoteTokensForNative`, `WNATIVE()`, `t0()`, `dev()` do NOT exist on the
  Launchpad (verified by reverting `eth_call`); see `src/tzero/chain.mjs`.
- **Sourcify exact_match** for Launchpad + $T0 (2026-11-04) is the available
  verification evidence; Basescan pages returned 403 and its API needs a key.
- Zero mainnet is expected **Q4 2026** per in-app docs (no exact date) —
  the "30 Nov 2026" date from secondary sources is superseded.
- The Vercel preview deployment `tzero-app.vercel.app` is stale (its
  `/api/home` 404s, `/api/stats` returns all zeros) — never use it as a
  data source.
- `?fresh=<ms>` is the client's cache-buster after a mutation.
- The live browser tool cannot open DevTools Network; bundle analysis
  (curl + grep) is the reliable way to find API paths.
