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
 * getLogs with automatic range splitting + pacing. Providers cap eth_getLogs
 * ranges differently (Alchemy Free tier: 10 blocks; public RPC: 200). A
 * request the provider rejects as too wide is split in half recursively
 * until it succeeds, and the working cap is remembered for the rest of
 * the process so later chunks go straight to cap-sized pieces (no wasted
 * probes). Calls are paced ~120ms apart: without pacing, a split backfill
 * fires dozens of requests per second and trips Alchemy's
 * compute-units-per-second limit (429). Only range-limit errors split;
 * anything else (e.g. 429 rate limit) rethrows immediately (the caller's
 * withRetry handles backoff). Exported for unit tests.
 */
let knownLogRangeCap = null; // learned per process: max eth_getLogs range the RPC accepts
const LOG_CALL_GAP_MS = 120; // pace sequential eth_getLogs calls (Alchemy CU/s + public RPC 25/s)
export async function getLogsSafe(provider, filter) {
  const from = Number(filter.fromBlock);
  const to = Number(filter.toBlock);
  if (
    knownLogRangeCap !== null &&
    Number.isFinite(from) &&
    Number.isFinite(to) &&
    to - from + 1 > knownLogRangeCap
  ) {
    const out = [];
    for (let s = from; s <= to; s += knownLogRangeCap) {
      const e = Math.min(s + knownLogRangeCap - 1, to);
      out.push(...(await getLogsSafe(provider, { ...filter, fromBlock: s, toBlock: e })));
    }
    return out;
  }
  await new Promise((r) => setTimeout(r, LOG_CALL_GAP_MS));
  try {
    return await provider.getLogs(filter);
  } catch (e) {
    const msg = `${e?.message ?? ''} ${e?.code ?? ''} ${JSON.stringify(e?.info ?? '')}`;
    if (e?.error?.code === 429 || /429|too many requests|rate limit|compute units/i.test(msg)) throw e;
    const rangeError = /400|range|exceed|too large|limit|bad request/i.test(msg);
    if (!rangeError || !Number.isFinite(from) || !Number.isFinite(to) || to - from < 1) throw e;
    knownLogRangeCap = 10; // Alchemy Free tier cap; below every known provider cap
    const mid = Math.floor((from + to) / 2);
    const a = await getLogsSafe(provider, { ...filter, toBlock: mid });
    const b = await getLogsSafe(provider, { ...filter, fromBlock: mid + 1 });
    return [...a, ...b];
  }
}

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
 * (inclusive), paginated in 200-block chunks (split further when the
 * provider caps ranges — see getLogsSafe). Returns { buyers: Set,
 * checkedBlock }. Throws on RPC failure — the caller falls back to the
 * trade list / fails closed.
 */
export async function countOutsideBuys(provider, token, fromBlock, { launchpad, minTokensWei, exclude = new Set(), toBlock = null } = {}) {
  const to = toBlock ?? (await provider.getBlockNumber());
  const buyers = new Set();
  let checkedBlock = Number(fromBlock);
  let chunks = 0;
  for (let start = Number(fromBlock); start <= to && chunks < MAX_LOG_CHUNKS; start += LOG_BLOCK_CHUNK, chunks++) {
    const end = Math.min(start + LOG_BLOCK_CHUNK - 1, to);
    const logs = await getLogsSafe(provider, {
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

// ---- On-chain token discovery + trades from Launchpad events (user,
// 2026-11-16: the Tzero API feed/indexer froze ~8h — the sniper's only
// detection source went blind, and new tokens 404 on the mission API.
// These events are the fallback that does not depend on the API at all.
// ABI verified from Sourcify exact_match for the Launchpad
// 0xbce48917C41BB45Ad15f859E4Bf0e4EEa74bAd5c:
//   TokenCreated(address token, address creator, uint256 id, string name, string symbol, string uri)
//   Trade(address token, address trader, bool isBuy, uint256 nativeAmount, uint256 tokenAmount, uint256 fee, uint256 vNative, uint256 vToken)
const TOKEN_CREATED_IFACE = new ethers.Interface([
  'event TokenCreated(address indexed token, address indexed creator, uint256 indexed id, string name, string symbol, string uri)',
]);
const TRADE_IFACE = new ethers.Interface([
  'event Trade(address indexed token, address indexed trader, bool isBuy, uint256 nativeAmount, uint256 tokenAmount, uint256 fee, uint256 vNative, uint256 vToken)',
]);
export const TOKEN_CREATED_EVENT_TOPIC = TOKEN_CREATED_IFACE.getEvent('TokenCreated').topicHash;
export const TRADE_EVENT_TOPIC = TRADE_IFACE.getEvent('Trade').topicHash;

/**
 * Pure: TokenCreated logs -> created-token records.
 * `timestamps` maps blockNumber -> unix seconds (from getBlock). A record
 * whose block timestamp is unknown gets firstSeenMs null — the caller
 * (firstSeenFromCreatedTokens) skips it, so a token can never look
 * fresher than its creation block (fail-closed on age).
 */
export function createdTokensFromLogs(logs, { timestamps = new Map() } = {}) {
  const out = [];
  for (const log of logs ?? []) {
    let parsed;
    try {
      parsed = TOKEN_CREATED_IFACE.parseLog(log);
    } catch {
      continue;
    }
    if (!parsed || parsed.name !== 'TokenCreated') continue;
    const a = parsed.args;
    const block = Number(log.blockNumber);
    const ts = timestamps.get(block);
    out.push({
      token: String(a.token ?? ''),
      creator: String(a.creator ?? '').toLowerCase(),
      id: a.id?.toString?.() ?? null,
      name: a.name ?? null,
      symbol: a.symbol ?? null,
      uri: a.uri ?? null,
      blockNumber: block,
      firstSeenMs: typeof ts === 'number' && Number.isFinite(ts) ? ts * 1000 : null,
    });
  }
  return out;
}

/**
 * Pure: Trade logs -> trades in the /api/missions/{token}/trades shape
 * ({txHash, block, logIndex, timestamp (seconds), trader, side,
 * nativeAmount (ETH decimal string), tokenAmount (decimal string)}), so
 * the sniper's existing pure checks (distinctTraders, gbPatternBuy,
 * maxHolderShareBps, maxSellFracBps, qualifyingBuyersFromTrades) work
 * unchanged on on-chain data. Trades whose block timestamp is unknown
 * get timestamp null — the time-based checks treat them as invisible
 * (fail-closed: they can neither fake a recent trade nor count as an
 * outside buy after our buy).
 */
export function tradesFromTradeLogs(logs, { timestamps = new Map() } = {}) {
  const out = [];
  for (const log of logs ?? []) {
    let parsed;
    try {
      parsed = TRADE_IFACE.parseLog(log);
    } catch {
      continue;
    }
    if (!parsed || parsed.name !== 'Trade') continue;
    const a = parsed.args;
    const block = Number(log.blockNumber);
    const ts = timestamps.get(block);
    out.push({
      txHash: log.transactionHash ?? null,
      block,
      logIndex: Number(log.index ?? log.logIndex ?? 0),
      timestamp: typeof ts === 'number' && Number.isFinite(ts) ? ts : null,
      trader: String(a.trader ?? '').toLowerCase(),
      side: a.isBuy ? 'buy' : 'sell',
      nativeAmount: ethers.formatEther(a.nativeAmount ?? 0n),
      tokenAmount: ethers.formatEther(a.tokenAmount ?? 0n),
    });
  }
  return out;
}

/**
 * Live: tokens created in (fromBlock, toBlock] from TokenCreated events,
 * paginated in 200-block chunks (split further when the provider caps
 * ranges — see getLogsSafe). Returns { tokens: [...createdTokensFromLogs],
 * checkedBlock }. Throws on RPC failure — the caller must NOT advance its
 * watermark then, so the range is retried next scan instead of silently
 * skipped.
 */
export async function getNewTokensFromEvents(provider, fromBlock, toBlock) {
  const to = Number(toBlock);
  const tokens = [];
  let checkedBlock = Number(fromBlock) - 1;
  let chunks = 0;
  for (let start = Number(fromBlock); start <= to && chunks < MAX_LOG_CHUNKS; start += LOG_BLOCK_CHUNK, chunks++) {
    const end = Math.min(start + LOG_BLOCK_CHUNK - 1, to);
    const logs = await getLogsSafe(provider, {
      address: CONTRACTS.launchpad,
      topics: [TOKEN_CREATED_EVENT_TOPIC],
      fromBlock: start,
      toBlock: end,
    });
    const timestamps = new Map();
    for (const b of [...new Set(logs.map((l) => Number(l.blockNumber)))]) {
      const blk = await provider.getBlock(b);
      if (!blk) throw new Error(`getBlock(${b}) returned null while discovering new tokens`);
      timestamps.set(b, Number(blk.timestamp));
    }
    tokens.push(...createdTokensFromLogs(logs, { timestamps }));
    checkedBlock = end;
  }
  return { tokens, checkedBlock };
}

/**
 * Live: trades of one token in [fromBlock, toBlock] from Trade events,
 * in the API trade-list shape (see tradesFromTradeLogs). Throws on RPC
 * failure — the caller falls back / fails closed.
 */
export async function getOnChainTrades(provider, token, fromBlock, toBlock) {
  const to = Number(toBlock ?? (await provider.getBlockNumber()));
  const logs = [];
  let chunks = 0;
  for (let start = Number(fromBlock); start <= to && chunks < MAX_LOG_CHUNKS; start += LOG_BLOCK_CHUNK, chunks++) {
    const end = Math.min(start + LOG_BLOCK_CHUNK - 1, to);
    const chunk = await getLogsSafe(provider, {
      address: CONTRACTS.launchpad,
      topics: [TRADE_EVENT_TOPIC, ethers.zeroPadValue(requireAddress(token, 'token'), 32)],
      fromBlock: start,
      toBlock: end,
    });
    logs.push(...chunk);
  }
  const timestamps = new Map();
  for (const b of [...new Set(logs.map((l) => Number(l.blockNumber)))]) {
    const blk = await provider.getBlock(b);
    if (!blk) throw new Error(`getBlock(${b}) returned null while reading on-chain trades`);
    timestamps.set(b, Number(blk.timestamp));
  }
  return tradesFromTradeLogs(logs, { timestamps });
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
