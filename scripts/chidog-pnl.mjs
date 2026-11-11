// One-off P&L check for ChiDog sells: ETH received per wallet =
// balance(block of sell tx) - balance(block before) + gas spent in that tx.
import { JsonRpcProvider, formatEther } from 'ethers';

const RPC = process.env.TZERO_RPC_URL || 'https://sepolia.base.org';
const provider = new JsonRpcProvider(RPC);

const sells = [
  { w: 1, tx: '0x57249dba499d662291d5a4a95692ea1d3e3ab5830814d94d54ab3b54f9cd177d', buyEth: '0.01' },
  { w: 3, tx: '0x27c2b1a8c1b30a181334a4ec509288a7468447144d729cf75a7a6b2fae75f751', buyEth: '0.03' },
  { w: 4, tx: '0xf880031e7ee699b9ecfd6ebe0fe125a95e754f137eb6578f76f19b4d09bff130', buyEth: '0.03' },
  { w: 5, tx: '0x4647bc15925b45081dc40c61d2a133faa5f2ba6cc21d8693a4b01a4303bb59a4', buyEth: '0.03' },
  { w: 6, tx: '0x5883dc3da9cb7b5723f7cb19203c569eb19244934756ede761d041b27e37d3e6', buyEth: '0.03' },
];

let totalProceeds = 0n;
let totalBuy = 0n;
for (const s of sells) {
  const rc = await provider.getTransactionReceipt(s.tx);
  if (!rc) { console.log(`wallet #${s.w}: receipt not found`); continue; }
  const from = rc.from;
  const before = await provider.getBalance(from, rc.blockNumber - 1);
  const after = await provider.getBalance(from, rc.blockNumber);
  const gas = rc.gasUsed * rc.gasPrice;
  const received = after - before + gas; // ETH in from the sell
  totalProceeds += received;
  totalBuy += BigInt(Math.round(parseFloat(s.buyEth) * 1e18));
  console.log(`wallet #${s.w}: buy ${s.buyEth} ETH, proceeds ${formatEther(received)} ETH, net ${formatEther(received - BigInt(Math.round(parseFloat(s.buyEth) * 1e18)))} ETH (gas ${formatEther(gas)} ETH)`);
}
console.log(`TOTAL: buys ${formatEther(totalBuy)} ETH, proceeds ${formatEther(totalProceeds)} ETH, net P&L ${formatEther(totalProceeds - totalBuy)} ETH`);
