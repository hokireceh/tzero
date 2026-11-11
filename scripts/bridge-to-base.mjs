// Bridge Sepolia ETH -> Base Sepolia ETH via the canonical OP Stack bridge.
// Usage:
//   node scripts/bridge-to-base.mjs --amount 0.05          -> dry-run (prints the plan)
//   node scripts/bridge-to-base.mjs --amount 0.05 --live   -> broadcasts the deposit
// DRY-RUN BY DEFAULT. Live requires --live and a funded automation wallet
// in .env (Sepolia ETH). The deposit goes to the SAME address on Base
// Sepolia (depositETHTo with the wallet as recipient).
// How it works (verified against Base docs + OP Stack spec):
//   L1StandardBridge (Sepolia) 0xfd0Bf71F60660E2f608ed56e1659C450eB113120
//   depositETHTo(address _to, uint32 _minGasLimit, bytes _extraData) payable
//   with _minGasLimit = 200_000 (RECEIVE_DEFAULT_GAS_LIMIT).
// Deposits finalize on L2 in minutes under normal operation (bounded < 1 day
// per spec). The reverse trip (Base Sepolia -> Sepolia) needs the ~7-day
// challenge period and is NOT implemented here.
// Safety: amount is required (no default), balance + gas reserve are
// checked before broadcasting, and the recipient is always the wallet
// itself — never a third-party address.
import { ethers } from 'ethers';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BRIDGE_DEPOSIT_MIN_GAS_LIMIT,
  L1_STANDARD_BRIDGE_SEPOLIA,
  SEPOLIA_CHAIN_ID,
  SEPOLIA_RPC_URLS,
} from '../src/tzero/config.mjs';
import { loadEnv } from '../src/tzero/env.mjs';

const BRIDGE_ABI = [
  'function depositETHTo(address _to, uint32 _minGasLimit, bytes _extraData) payable',
  'function depositETH(uint32 _minGasLimit, bytes _extraData) payable',
];

export const bridgeIface = new ethers.Interface(BRIDGE_ABI);

export function parseAmount(argv) {
  const idx = argv.indexOf('--amount');
  if (idx === -1 || !argv[idx + 1]) {
    throw new Error('Missing --amount <eth> (e.g. --amount 0.05). No default amount is assumed.');
  }
  const value = ethers.parseEther(argv[idx + 1]);
  if (value <= 0n) throw new Error('--amount must be > 0');
  return value;
}

/** Pure builder: the deposit transaction request (no signing, no sending). */
export function buildDepositRequest({ to, amountWei, minGasLimit = BRIDGE_DEPOSIT_MIN_GAS_LIMIT }) {
  if (!ethers.isAddress(to)) throw new Error(`Invalid recipient: ${to}`);
  return {
    to: L1_STANDARD_BRIDGE_SEPOLIA,
    value: BigInt(amountWei),
    data: bridgeIface.encodeFunctionData('depositETHTo', [to, minGasLimit, '0x']),
    description: `Bridge ${ethers.formatEther(BigInt(amountWei))} Sepolia ETH -> Base Sepolia (recipient ${to})`,
  };
}

/** Try the public Sepolia RPCs in order; return the first that answers
 *  with the correct chain id. Public RPCs are flaky — never rely on one. */
export async function getSepoliaProvider() {
  const errors = [];
  for (const url of SEPOLIA_RPC_URLS) {
    try {
      const provider = new ethers.JsonRpcProvider(url);
      const network = await provider.getNetwork();
      if (network.chainId === BigInt(SEPOLIA_CHAIN_ID)) return provider;
      errors.push(`${url}: chainId ${network.chainId}`);
    } catch (err) {
      errors.push(`${url}: ${err.message?.slice(0, 120) ?? err}`);
    }
  }
  throw new Error(`No Sepolia RPC answered with chain ${SEPOLIA_CHAIN_ID}:\n- ${errors.join('\n- ')}`);
}

export async function runBridge({ amountWei, live = false } = {}) {
  const env = loadEnv(join(dirname(fileURLToPath(import.meta.url)), '..'));
  const provider = await getSepoliaProvider();
  if (!env.TZERO_WALLET_PRIVATE_KEY) throw new Error('Missing TZERO_WALLET_PRIVATE_KEY in .env');
  const signer = new ethers.Wallet(env.TZERO_WALLET_PRIVATE_KEY, provider);
  const request = buildDepositRequest({ to: signer.address, amountWei });
  const balance = await provider.getBalance(signer.address);
  const feeData = await provider.getFeeData();
  const gasPrice = feeData.gasPrice ?? 0n;
  const estimatedGas = 250_000n; // deposit tx gas, upper estimate
  const reserve = estimatedGas * gasPrice;
  if (balance < BigInt(amountWei) + reserve) {
    throw new Error(
      `Insufficient Sepolia balance: ${ethers.formatEther(balance)} ETH, need ${ethers.formatEther(BigInt(amountWei))} + ~${ethers.formatEther(reserve)} gas reserve`,
    );
  }
  if (!live) {
    return { dryRun: true, request, wallet: signer.address, balanceEth: ethers.formatEther(balance), gasReserveEth: ethers.formatEther(reserve) };
  }
  const tx = await signer.sendTransaction({ to: request.to, value: request.value, data: request.data });
  const receipt = await tx.wait(1);
  if (receipt.status !== 1) throw new Error(`Bridge deposit reverted: ${tx.hash}`);
  return { dryRun: false, txHash: tx.hash, wallet: signer.address, amountEth: ethers.formatEther(BigInt(amountWei)) };
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  const live = process.argv.includes('--live');
  let result;
  try {
    const amountWei = parseAmount(process.argv.slice(2));
    result = await runBridge({ amountWei, live });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`Bridge refused: ${err.message}`);
    process.exit(1);
  }
  if (result.dryRun) {
    // eslint-disable-next-line no-console
    console.log('DRY-RUN — nothing was broadcast.');
    // eslint-disable-next-line no-console
    console.log(`${result.request.description}\nWallet: ${result.wallet}\nSepolia balance: ${result.balanceEth} ETH (reserve ~${result.gasReserveEth} ETH)`);
    // eslint-disable-next-line no-console
    console.log('Re-run with --live to broadcast the deposit.');
  } else {
    // eslint-disable-next-line no-console
    console.log(`Deposit broadcast: ${result.txHash}`);
    // eslint-disable-next-line no-console
    console.log(`${result.amountEth} Sepolia ETH is on its way to ${result.wallet} on Base Sepolia (usually a few minutes).`);
  }
}
