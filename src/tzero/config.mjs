// Single source of truth for Tzero Testnet configuration.
// Verified from the frontend bundle + /docs/contracts + live eth_chainId.
// WARNING: this testnet runs on Base Sepolia (chain 84532), NOT on the Zero
// chain. Zero L1 is the later mainnet; its addresses are not published yet.
import { loadEnv } from './env.mjs';
export const CHAIN_ID = 84532;
export const CHAIN_NAME = 'Base Sepolia';
export const NATIVE_SYMBOL = 'ETH';
export const NATIVE_DECIMALS = 18;

export const API_BASE =
  process.env.TZERO_API_BASE || 'https://testnet.tzer0.fun';
// Direct chain reads should use this public RPC, not the app's /api/rpc proxy.
// Precedence: process.env (inline override) > .env TZERO_RPC_URL (user-provided
// endpoint, e.g. Alchemy — key stays in .env, never committed) > public default.
// Switched to a user-provided endpoint 2026-11-16: sepolia.base.org flapped
// (503 / -32004) and blinded the sniper ~30 min on 2026-11-16 22:00 WIB.
export const RPC_URL =
  process.env.TZERO_RPC_URL || loadEnv().TZERO_RPC_URL || 'https://sepolia.base.org';
export const EXPLORER = 'https://sepolia.basescan.org';

export const CONTRACTS = Object.freeze({
  launchpad: '0xbce48917C41BB45Ad15f859E4Bf0e4EEa74bAd5c',
  tzeroSwapFactory: '0xf9CE1F9D20d5d42515b27fE2A5380B89A0Be927E',
  tzeroSwapRouter: '0x21BbD201c69d0091707d0367D3AD6875cEc150e1',
  feeSplitter: '0x1C69a90c69fdb2F2E459fCA23cA6B22ACD707B3b',
  t0Staking: '0x221De22612E65093Fc43164dae84fa6Bd79E6239',
  t0Token: '0x15522727F10Ea666Ebb4fD4c23B394580F10FED4',
  weth: '0x4200000000000000000000000000000000000006',
});

// $T0 pair on TzeroSwap (verified on-chain via curve(T0).pair and
// factory.getPair(T0), 2026-11-11). token0 = $T0, token1 = WETH.
export const T0_PAIR = '0xb1aa51DfE0D5ccDd3a27ef5fF09D94311c1884f4';
// Fee splitter dev (verified on-chain via splitter.dev(), 2026-11-11).
export const SPLITTER_DEV = '0xfE2858A4d7E3a006F17ce0be6c693EcCb42de954';

// Canonical bridge Sepolia -> Base Sepolia (OP Stack L1StandardBridge).
// Addresses from Base docs (docs.base.org/specifications/reference/base-contracts,
// updated 2026-11-10); flow from the OP Stack spec
// (specs.optimism.io — L1StandardBridge: receive() / depositETH / depositETHTo).
export const SEPOLIA_CHAIN_ID = 11155111;
// Public Sepolia RPCs, tried in order (rpc.sepolia.org was flaky — 522 —
// when tested 2026-11-11; publicnode answered first try).
export const SEPOLIA_RPC_URLS = [
  process.env.SEPOLIA_RPC_URL,
  'https://ethereum-sepolia-rpc.publicnode.com',
  'https://rpc.sepolia.org',
  'https://sepolia.drpc.org',
].filter(Boolean);
export const L1_STANDARD_BRIDGE_SEPOLIA = '0xfd0Bf71F60660E2f608ed56e1659C450eB113120';
export const L2_STANDARD_BRIDGE_BASE_SEPOLIA = '0x4200000000000000000000000000000000000010';
// Default min gas limit for the L2 deposit message (RECEIVE_DEFAULT_GAS_LIMIT).
export const BRIDGE_DEPOSIT_MIN_GAS_LIMIT = 200_000;

// Direct OptimismPortal deposit (SELF) — user asked 2026-11-16: deposits
// must show from == to == the wallet itself on L2, like the $T0 creator's
// funding tx. Calling OptimismPortal.depositTransaction directly with
// _to = the wallet (msg.sender is the wallet's own EOA) produces exactly
// that: the L2 deposit tx has from == to == wallet. Verified 2026-11-16:
// portal address from Base docs (updated 2026-11-13) AND on-chain
// L1CrossDomainMessenger.portal() returns this address; eth_call
// simulation of depositTransaction(wallet, 0.01 ETH, 200_000, false, 0x)
// with msg.value == _value succeeded (no revert, no extra ETH for L2 gas).
// The StandardBridge route stays available as a fallback builder.
export const OPTIMISM_PORTAL_SEPOLIA = '0x49f53e41452C74589E85cA1677426Ba426459e85';
// L2 gas limit for a plain ETH deposit to an EOA (needs 21_000; 200_000
// mirrors the bridge default and leaves ample margin).
export const PORTAL_DEPOSIT_GAS_LIMIT = 200_000;

// Frontend polling intervals (seconds) — do not poll faster than these.
export const POLL_INTERVAL_S = Object.freeze({
  feed: 15,
  home: 20,
  stats: 30,
});

// Points Season 0 rules (docs /docs/points; API data is provisional).
export const POINTS = Object.freeze({
  season: 0,
  eligibilityThreshold: 500,
  fuelPerEth: 1000,
  fuelHoldMinutes: 60,
  fuelDailyCapEth: 1,
  fuelMinBuyEth: 0.0005,
  crewPerInvite: 150,
  crewDailyMax: 5,
  liftoffCreatorBonus: 500,
  stakingDailyPool: 5000,
  stakingDailyCapPerWallet: 1000,
  stakingMinT0: 10_000_000,
  signalBonus: 200,
  signalFollowBonus: 100,
});

// Curve / fee facts from /docs/fuel, /docs/fees, /docs/liftoff.
export const CURVE = Object.freeze({
  totalSupply: 1_000_000_000,
  curveSupply: 793_100_000,
  lpReserve: 206_900_000,
  tradeFeeBps: 100, // 1% per buy/sell
  graduationFeeBps: 300, // 3% of native on liftoff
  virtualNativeEth: 0.1,
  liftoffNetBuyEthApprox: 0.28,
  liftoffGasLimit: 3_000_000,
});

export function assertChainId(chainId) {
  // ethers returns chainId as a BigInt; hex strings come from JSON-RPC.
  // Normalize everything to a plain Number before comparing — a strict
  // BigInt !== Number comparison would otherwise always fail.
  let id = chainId;
  if (typeof id === 'bigint') id = Number(id);
  else if (typeof id === 'string') id = Number.parseInt(id, 16);
  if (id !== CHAIN_ID) {
    throw new Error(
      `Wrong chain: got ${id}, expected Base Sepolia (${CHAIN_ID}). ` +
        'Refusing to proceed — this testnet is NOT the Zero chain.',
    );
  }
  return true;
}
