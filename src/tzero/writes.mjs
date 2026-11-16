// Gated write helpers — transaction REQUEST builders only.
// NOTHING in this module broadcasts a transaction on its own.
// Every broadcast requires ALL of:
//   1. an explicit `confirm: true` in the options, AND
//   2. a signer object supplied by the caller (ethers Signer with sendTransaction),
//   3. parameters (amounts, token, slippage) supplied by the user.
// Without those, the functions throw before touching the chain.
// Idempotency: these builders are pure — calling them twice with the same
// inputs returns the same request object; nothing is sent twice because
// nothing is sent here at all. The caller owns broadcast + receipt.
// ABIs are the exact fragments observed in the frontend bundle.
import { ethers } from 'ethers';
import { CONTRACTS, CURVE } from './config.mjs';

const LAUNCHPAD_WRITE_ABI = [
  'function create(string name, string symbol, string uri) payable returns (address token)',
  'function buy(address token, uint256 minTokensOut) payable returns (uint256 tokensOut)',
  'function sell(address token, uint256 tokensIn, uint256 minNativeOut) returns (uint256 nativeOut)',
];
const STAKING_WRITE_ABI = [
  'function stake(uint256 amount)',
  'function unstake(uint256 amount)',
  'function claim() returns (uint256)',
];
const ERC20_WRITE_ABI = ['function approve(address spender, uint256 amount) returns (bool)'];
const ROUTER_WRITE_ABI = [
  'function swapExactNativeForTokens(address token, uint256 minOut, address to, uint256 deadline) payable returns (uint256 amountOut)',
  'function swapExactTokensForNative(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) returns (uint256 amountOut)',
];

const launchpadIface = new ethers.Interface(LAUNCHPAD_WRITE_ABI);
const stakingIface = new ethers.Interface(STAKING_WRITE_ABI);
const erc20Iface = new ethers.Interface(ERC20_WRITE_ABI);
const routerIface = new ethers.Interface(ROUTER_WRITE_ABI);

function requireAddress(address, label) {
  if (typeof address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(address)) {
    throw new Error(`Invalid ${label}: expected a 0x Ethereum address, got ${String(address)}`);
  }
  return ethers.getAddress(address);
}

function requireConfirm(options) {
  if (!options || options.confirm !== true) {
    throw new Error(
      'Refusing to broadcast: pass {confirm: true} explicitly. ' +
        'Writes require the user\'s explicit approval for each transaction.',
    );
  }
  if (!options.signer || typeof options.signer.sendTransaction !== 'function') {
    throw new Error('Refusing to broadcast: no signer supplied. The user must provide a signer.');
  }
  return options.signer;
}

function requireName(name, label, minBytes, maxBytes) {
  const bytes = Buffer.byteLength(String(name ?? ''), 'utf8');
  if (bytes < minBytes || bytes > maxBytes) {
    throw new Error(`Invalid ${label}: must be ${minBytes}-${maxBytes} bytes, got ${bytes}`);
  }
  return String(name);
}

/** Build (do not send) a launch request. value = creationFee + initialBuy. */
export function buildCreateRequest({ name, symbol, uri, creationFeeWei, initialBuyWei = 0n }) {
  requireName(name, 'name', 1, 32);
  requireName(symbol, 'symbol', 1, 10);
  if (typeof uri !== 'string' || !uri.startsWith('https://')) {
    throw new Error('Invalid uri: token metadata URI must start with https://');
  }
  const value = BigInt(creationFeeWei) + BigInt(initialBuyWei);
  return {
    to: CONTRACTS.launchpad,
    value,
    data: launchpadIface.encodeFunctionData('create', [name, symbol, uri]),
    description: `Launch ${name} (${symbol}), value ${ethers.formatEther(value)} ETH (creation fee + initial buy)`,
  };
}

/** Build (do not send) a buy request. minTokensOut protects against slippage. */
export function buildBuyRequest({ token, minTokensOut, valueWei }) {
  return {
    to: CONTRACTS.launchpad,
    value: BigInt(valueWei),
    data: launchpadIface.encodeFunctionData('buy', [requireAddress(token, 'token'), BigInt(minTokensOut)]),
    description: `Buy ${token}, min out ${minTokensOut}, value ${ethers.formatEther(BigInt(valueWei))} ETH`,
  };
}

/** Build (do not send) a sell request. */
export function buildSellRequest({ token, tokensIn, minNativeOut }) {
  return {
    to: CONTRACTS.launchpad,
    value: 0n,
    data: launchpadIface.encodeFunctionData('sell', [
      requireAddress(token, 'token'),
      BigInt(tokensIn),
      BigInt(minNativeOut),
    ]),
    description: `Sell ${tokensIn} of ${token}, min native out ${minNativeOut}`,
  };
}

/** Build (do not send) a $T0 stake / unstake / claim request. */
export function buildStakeRequest({ amountWei, action = 'stake' }) {
  if (action === 'claim') {
    return { to: CONTRACTS.t0Staking, value: 0n, data: stakingIface.encodeFunctionData('claim', []), description: 'Claim $T0 staking rewards' };
  }
  if (action !== 'stake' && action !== 'unstake') {
    throw new Error(`Unknown staking action: ${action}`);
  }
  return {
    to: CONTRACTS.t0Staking,
    value: 0n,
    data: stakingIface.encodeFunctionData(action, [BigInt(amountWei)]),
    description: `${action} ${ethers.formatEther(BigInt(amountWei))} $T0`,
  };
}

/** Build (do not send) an ERC20 approve for the staking contract. */
export function buildApproveRequest({ token, spender, amountWei }) {
  return {
    to: requireAddress(token, 'token'),
    value: 0n,
    data: erc20Iface.encodeFunctionData('approve', [requireAddress(spender, 'spender'), BigInt(amountWei)]),
    description: `Approve ${spender} for ${amountWei} of ${token}`,
  };
}

/** Build (do not send) a post-liftoff buy on TzeroSwap (Uniswap V2):
 *  swapExactNativeForTokens(token, minOut, to, deadline) payable.
 *  The caller computes minOut from a reserves quote (see
 *  quoteBuyFromReserves in scripts/t0-plan.mjs) and supplies value. */
export function buildRouterBuyRequest({ token, minOut, to, valueWei, deadline }) {
  const toAddress = requireAddress(to, 'to');
  const deadlineSecs = BigInt(deadline);
  if (deadlineSecs <= 0n) throw new Error('Invalid deadline: must be a unix timestamp in seconds');
  return {
    to: CONTRACTS.tzeroSwapRouter,
    value: BigInt(valueWei),
    data: routerIface.encodeFunctionData('swapExactNativeForTokens', [
      requireAddress(token, 'token'),
      BigInt(minOut),
      toAddress,
      deadlineSecs,
    ]),
    description: `Swap ${ethers.formatEther(BigInt(valueWei))} native for ${token} (min out ${minOut}) to ${toAddress}`,
  };
}

/** Build (do not send) a post-liftoff sell on TzeroSwap (Uniswap V2):
 *  swapExactTokensForNative(token, amountIn, minOut, to, deadline).
 *  The caller must approve the router for `amountIn` first (see
 *  buildApproveRequest) and compute minOut from a router quote. */
export function buildRouterSellRequest({ token, amountIn, minOut, to, deadline }) {
  const toAddress = requireAddress(to, 'to');
  const deadlineSecs = BigInt(deadline);
  if (deadlineSecs <= 0n) throw new Error('Invalid deadline: must be a unix timestamp in seconds');
  return {
    to: CONTRACTS.tzeroSwapRouter,
    value: 0n,
    data: routerIface.encodeFunctionData('swapExactTokensForNative', [
      requireAddress(token, 'token'),
      BigInt(amountIn),
      BigInt(minOut),
      toAddress,
      deadlineSecs,
    ]),
    description: `Swap ${amountIn} of ${token} for native (min out ${minOut}) to ${toAddress}`,
  };
}

/**
 * Broadcast a request built by one of the builders above.
 * Gated: requires {confirm: true, signer}. Returns the receipt waiter.
 * The caller must verify the receipt and re-check state via the read API.
 */
export async function broadcast(request, options) {
  const signer = requireConfirm(options);
  if (!request || !request.to || !request.data) throw new Error('Invalid transaction request');
  const tx = await signer.sendTransaction({
    to: request.to,
    value: request.value ?? 0n,
    data: request.data,
    ...(options.gasLimit ? { gasLimit: BigInt(options.gasLimit) } : {}),
  });
  return tx;
}

/** Gas limit the frontend uses for buys that may trigger liftoff. */
export const LIFTOFF_GAS_LIMIT = CURVE.liftoffGasLimit;
