// On-chain reads for Tzero Testnet (Base Sepolia) via ethers v6.
// Read-only: only eth_call / eth_getCode / eth_getBalance. No signing here.
// ABIs are the exact human-readable fragments observed in the frontend
// bundle (see /tmp/tzero-discovery/abi_strings.txt in the discovery record).
import { ethers } from 'ethers';
import { CHAIN_ID, CONTRACTS, RPC_URL, assertChainId } from './config.mjs';

const LAUNCHPAD_ABI = [
  'function CREATION_FEE() view returns (uint256)',
  'function CURVE_SUPPLY() view returns (uint256)',
  'function GRADUATION_FEE_BPS() view returns (uint256)',
  'function LP_SUPPLY() view returns (uint256)',
  'function VIRTUAL_NATIVE() view returns (uint256)',
  'function VIRTUAL_TOKEN() view returns (uint256)',
  'function curve(address token) view returns (tuple(address creator, uint64 id, bool graduated, address pair, uint256 vNative, uint256 vToken, uint256 realNative, uint256 sold))',
  'function progressBps(address token) view returns (uint256)',
  'function quoteBuy(address token, uint256 nativeIn) view returns (uint256 tokensOut, uint256 fee, uint256 refund)',
  'function quoteSell(address token, uint256 tokensIn) view returns (uint256 nativeOut, uint256 fee)',
  'function tokenAt(uint256 i) view returns (address)',
  'function tokenCount() view returns (uint256)',
  'function getPair(address token) view returns (address)',
  'function creatorFees(address creator) view returns (uint256)',
  'function splitter() view returns (address)',
];

// CORRECTION (verified on-chain 2026-11-11): the bundle's ABI list is a
// MERGE of several contracts. These do NOT exist on the Launchpad and must
// never be called on it (they revert with no data):
//   quoteNativeForTokens / quoteTokensForNative — not on any contract seen
//   WNATIVE() — belongs to the factory
//   t0() — belongs to the staking contract
//   dev() — belongs to the fee splitter
//   launchpad() — belongs to the factory (the router does not have it)
const FACTORY_ABI = [
  'function WNATIVE() view returns (address)',
  'function launchpad() view returns (address)',
  'function getPair(address token) view returns (address)',
];
const SPLITTER_ABI = ['function dev() view returns (address)'];

// TzeroSwap router (Uniswap V2 port) — read-only quote for post-liftoff sells.
const ROUTER_READ_ABI = [
  'function getAmountsOut(uint256 amountIn, address[] memory path) view returns (uint256[] memory amounts)',
];

const STAKING_ABI = [
  'function pending(address user) view returns (uint256)',
  'function staked(address user) view returns (uint256)',
  'function totalStaked() view returns (uint256)',
  'function t0() view returns (address)',
];

const ERC20_ABI = [
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address account) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
];

export function getProvider(rpcUrl = RPC_URL) {
  return new ethers.JsonRpcProvider(rpcUrl);
}

export async function assertProviderChain(provider) {
  const network = await provider.getNetwork();
  assertChainId(network.chainId);
  return network.chainId;
}

function requireAddress(address, label) {
  if (typeof address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(address)) {
    throw new Error(`Invalid ${label}: expected a 0x Ethereum address, got ${String(address)}`);
  }
  return ethers.getAddress(address);
}

export function launchpad(provider) {
  return new ethers.Contract(CONTRACTS.launchpad, LAUNCHPAD_ABI, provider);
}

export function staking(provider) {
  return new ethers.Contract(CONTRACTS.t0Staking, STAKING_ABI, provider);
}

export function factory(provider) {
  return new ethers.Contract(CONTRACTS.tzeroSwapFactory, FACTORY_ABI, provider);
}

export function feeSplitter(provider) {
  return new ethers.Contract(CONTRACTS.feeSplitter, SPLITTER_ABI, provider);
}

export function router(provider) {
  return new ethers.Contract(CONTRACTS.tzeroSwapRouter, ROUTER_READ_ABI, provider);
}

/** Uniswap V2 quote: how much `path` output for `amountIn` of path[0].
 * NOTE (2026-11-11): router.getAmountsOut REVERTS on TzeroSwap for every
 * token, including $T0 — the router was built against a standard
 * factory.getPair(tokenA, tokenB), but the deployed factory only has
 * getPair(token) (1 arg; verified: factory.getPair(T0) -> T0 pair).
 * Do not use this for sells; use getPairAddress + quoteSellFromReserves
 * below instead. Kept for reference / future router fixes. */
export async function getAmountsOut(provider, amountInWei, path) {
  const amounts = await router(provider).getAmountsOut(
    BigInt(amountInWei),
    path.map((a) => requireAddress(a, 'path token')),
  );
  return amounts.map((a) => BigInt(a));
}

const PAIR_ABI = [
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
];

/** The TzeroSwap pair for a token (vs WNATIVE). The factory's getPair
 * takes ONE argument (the token); the 2-arg Uniswap form does not exist
 * and reverts. Returns the pair address or the zero address. */
export async function getPairAddress(provider, token) {
  return factory(provider).getPair(requireAddress(token, 'token'));
}

/**
 * Constant-product quote for selling `amountInWei` of `token` for native,
 * read straight from the pair's reserves (Uniswap V2 formula, 0.3% fee:
 * amountOut = amountIn*997*reserveOut / (reserveIn*1000 + amountIn*997)).
 * Used because router.getAmountsOut reverts on TzeroSwap (see above).
 * The live sell calibrates the real fee: if a swap reverts on minOut,
 * the fee is higher than 0.3% and the quote must be re-derived.
 */
export function amountOutForReserves({ amountIn, reserveIn, reserveOut, feeBps = 30 }) {
  const amountInWei = BigInt(amountIn);
  const feeComplement = 10000n - BigInt(feeBps);
  return (amountInWei * feeComplement * BigInt(reserveOut)) / (BigInt(reserveIn) * 10000n + amountInWei * feeComplement);
}

/** Reserves quote for a token -> native sell. Returns {pair, amountOut}. */
export async function quoteSellFromReserves(provider, token, amountInWei) {
  const pairAddress = await getPairAddress(provider, token);
  if (pairAddress === ethers.ZeroAddress) {
    throw new Error(`No TzeroSwap pair for ${token} (not graduated / no liquidity yet)`);
  }
  const pair = new ethers.Contract(pairAddress, PAIR_ABI, provider);
  const [token0, token1] = await Promise.all([pair.token0(), pair.token1()]);
  const [reserve0, reserve1] = await pair.getReserves();
  const wnative = await factory(provider).WNATIVE();
  const tokenIs0 = ethers.getAddress(token) === ethers.getAddress(token0);
  const reserveIn = tokenIs0 ? reserve0 : reserve1;
  const reserveOut = tokenIs0 ? reserve1 : reserve0;
  if (reserveIn === 0n || reserveOut === 0n) throw new Error(`Pair ${pairAddress} has empty reserves`);
  return { pair: pairAddress, amountOut: amountOutForReserves({ amountIn: amountInWei, reserveIn, reserveOut }) };
}

/** Verified ownership map (eth_call, 2026-11-11):
 *  factory.WNATIVE() -> WETH; factory.launchpad() -> launchpad;
 *  factory.getPair(T0) -> T0 pair; splitter.dev() -> 0xfE28…de954;
 *  staking.t0() -> $T0. */
export async function getFactoryInfo(provider) {
  const f = factory(provider);
  const [wnative, launchpadAddress, pairT0] = await Promise.all([
    f.WNATIVE(),
    f.launchpad(),
    f.getPair(CONTRACTS.t0Token),
  ]);
  return { wnative, launchpad: launchpadAddress, pairT0 };
}

export async function getSplitterDev(provider) {
  return feeSplitter(provider).dev();
}

export async function getStakingToken(provider) {
  return staking(provider).t0();
}

export function erc20(address, provider) {
  return new ethers.Contract(requireAddress(address, 'token'), ERC20_ABI, provider);
}

/** Launchpad constants. Values are read live — never hardcode them. */
export async function getLaunchpadConstants(provider) {
  const lp = launchpad(provider);
  const [creationFee, virtualNative, virtualToken, graduationFeeBps, curveSupply, lpSupply] =
    await Promise.all([
      lp.CREATION_FEE(),
      lp.VIRTUAL_NATIVE(),
      lp.VIRTUAL_TOKEN(),
      lp.GRADUATION_FEE_BPS(),
      lp.CURVE_SUPPLY(),
      lp.LP_SUPPLY(),
    ]);
  return { creationFee, virtualNative, virtualToken, graduationFeeBps, curveSupply, lpSupply };
}

export async function getCurve(provider, token) {
  const curve = await launchpad(provider).curve(requireAddress(token, 'token'));
  return {
    creator: curve.creator,
    id: curve.id,
    graduated: curve.graduated,
    pair: curve.pair,
    vNative: curve.vNative,
    vToken: curve.vToken,
    realNative: curve.realNative,
    sold: curve.sold,
  };
}

export async function getProgressBps(provider, token) {
  return launchpad(provider).progressBps(requireAddress(token, 'token'));
}

// ---- Outside-buy tracing from on-chain Transfer logs (user, 2026-11-13:
// the progress exit waits for 2 distinct outside buys — counted from the
// chain, not the Tzero indexer, which 503s often). A buy on the curve is
// an ERC20 Transfer FROM the launchpad TO the buyer; a sell is the
// reverse (buyer -> launchpad). Verified live on OR667077 (2026-11-13):
// blocks 57926448 + 57926738 show launchpad -> 0x40EA... / 0x0C7d...
// with the exact token amounts the API reported.
export const TRANSFER_EVENT_TOPIC = ethers.id('Transfer(address,address,uint256)');
const LOG_BLOCK_CHUNK = 200; // public RPC eth_getLogs limit (Base Sepolia)
const MAX_LOG_CHUNKS = 120; // ~14h of blocks; positions cut-loss at 4h anyway

/**
 * Pure: distinct qualifying outside buyers from ERC20 Transfer logs.
 * `logs` are ethers log objects ({ topics: [topic0, from, to], data,
 * blockNumber }). Qualifies when the transfer is FROM `launchpad`,
 * amount >= minTokensWei, and buyer not in `exclude` (lowercased set:
 * our fleet wallets, guard wallet, token creator). Returns a Set of
 * lowercased buyer addresses.
 */
export function qualifyingBuyersFromTransferLogs(logs, { launchpad, minTokensWei, exclude = new Set() }) {
  const launch = String(launchpad ?? '').toLowerCase();
  const min = BigInt(minTokensWei ?? 0n);
  const out = new Set();
  for (const log of logs ?? []) {
    const topics = log?.topics ?? [];
    if (topics[0] !== TRANSFER_EVENT_TOPIC) continue;
    const from = `0x${String(topics[1] ?? '').slice(-40)}`.toLowerCase();
    if (from !== launch) continue; // buys only (sells go TO the launchpad)
    const to = `0x${String(topics[2] ?? '').slice(-40)}`.toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(to)) continue;
    if (exclude.has(to)) continue;
    let amount = 0n;
    try {
      amount = BigInt(log?.data ?? '0');
    } catch {
      continue;
    }
    if (amount < min) continue;
    out.add(to);
  }
  return out;
}

/**
 * Live: distinct qualifying outside buyers of `token` since `fromBlock`
 * (inclusive), paginated in 200-block chunks (public RPC limit).
 * Returns { buyers: Set, checkedBlock }. Throws on RPC failure — the
 * caller falls back to the trade list / fails closed.
 */
export async function countOutsideBuys(provider, token, fromBlock, { launchpad, minTokensWei, exclude = new Set(), toBlock = null } = {}) {
  const to = toBlock ?? (await provider.getBlockNumber());
  const buyers = new Set();
  let checkedBlock = Number(fromBlock);
  let chunks = 0;
  for (let start = Number(fromBlock); start <= to && chunks < MAX_LOG_CHUNKS; start += LOG_BLOCK_CHUNK, chunks++) {
    const end = Math.min(start + LOG_BLOCK_CHUNK - 1, to);
    const logs = await provider.getLogs({
      address: requireAddress(token, 'token'),
      topics: [TRANSFER_EVENT_TOPIC],
      fromBlock: start,
      toBlock: end,
    });
    for (const b of qualifyingBuyersFromTransferLogs(logs, { launchpad, minTokensWei, exclude })) buyers.add(b);
    checkedBlock = end;
  }
  return { buyers, checkedBlock };
}

// NOTE: quoteBuy / quoteSell revert with "GRADUATED" once a token has
// graduated (liftoff) — quotes only work while the token is still on the
// curve. Verified live on $T0 (graduated, progressBps 10000).
export async function quoteBuy(provider, token, nativeInWei) {
  const [tokensOut, fee, refund] = await launchpad(provider).quoteBuy(
    requireAddress(token, 'token'),
    BigInt(nativeInWei),
  );
  return { tokensOut, fee, refund };
}

export async function quoteSell(provider, token, tokensIn) {
  const [nativeOut, fee] = await launchpad(provider).quoteSell(
    requireAddress(token, 'token'),
    BigInt(tokensIn),
  );
  return { nativeOut, fee };
}

export async function getStaking(provider, user = null) {
  const stakingContract = staking(provider);
  const totalStaked = await stakingContract.totalStaked();
  const out = { totalStaked };
  if (user) {
    const address = requireAddress(user, 'user');
    const [staked, pending] = await Promise.all([
      stakingContract.staked(address),
      stakingContract.pending(address),
    ]);
    out.user = { address, staked, pending };
  }
  return out;
}

export async function getTokenMeta(provider, token) {
  const contract = erc20(token, provider);
  const [name, symbol, decimals, totalSupply] = await Promise.all([
    contract.name(),
    contract.symbol(),
    contract.decimals(),
    contract.totalSupply(),
  ]);
  return { name, symbol, decimals, totalSupply };
}

/** True if an address has deployed code on this chain. */
export async function hasCode(provider, address) {
  const code = await provider.getCode(requireAddress(address, 'address'));
  return code !== '0x';
}
