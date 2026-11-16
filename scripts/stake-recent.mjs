// One-off: last 10-20 stake/unstake events on the $T0 staking contract.
// Read-only. Walks back in 200-block chunks until it has >=20 stake/unstake
// events or hits MAX_CHUNKS. Prints raw topic0 stats + decoded events with
// ETH value at current pair price.
import { ethers } from 'ethers';

const RPC = 'https://sepolia.base.org';
const STAKING = '0x221De22612E65093Fc43164dae84fa6Bd79E6239';
const T0 = '0x15522727F10Ea666Ebb4fD4c23B394580F10FED4';
const PAIR = '0xb1aa51DfE0D5ccDd3a27ef5fF09D94311c1884f4';
const TARGET = 20;
const MAX_CHUNKS = 120;

const CANDIDATES = [
  'Staked(address,uint256)',
  'Unstaked(address,uint256)',
  'Stake(address,uint256)',
  'Unstake(address,uint256)',
  'Deposit(address,uint256)',
  'Withdraw(address,uint256)',
  'Claimed(address,uint256)',
  'RewardPaid(address,uint256)',
];
const TOPIC_TO_NAME = new Map(CANDIDATES.map((s) => [ethers.id(s), s]));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC);
  const now = await provider.getBlockNumber();
  console.log(`current block: ${now}`);

  // Spot price ETH per T0 from pair reserves.
  const pair = new ethers.Contract(
    PAIR,
    [
      'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32)',
      'function token0() view returns (address)',
    ],
    provider,
  );
  const [token0, res] = await Promise.all([pair.token0(), pair.getReserves()]);
  const t0Is0 = token0.toLowerCase() === T0.toLowerCase();
  const reserveT0 = t0Is0 ? res[0] : res[1];
  const reserveEth = t0Is0 ? res[1] : res[0];
  const price = Number(ethers.formatEther(reserveEth)) / Number(ethers.formatEther(reserveT0));
  console.log(`pair reserves: T0 ${ethers.formatEther(reserveT0)} | ETH ${ethers.formatEther(reserveEth)}`);
  console.log(`spot: ${price} ETH/T0  (1 ETH = ${(1 / price).toLocaleString('en-US', { maximumFractionDigits: 0 })} T0)`);
  console.log(`min stake 10jt T0 = ${(10_000_000 * price).toFixed(2)} ETH at spot`);

  const staking = new ethers.Contract(
    STAKING,
    ['function totalStaked() view returns (uint256)'],
    provider,
  );
  console.log(`totalStaked: ${ethers.formatEther(await staking.totalStaked())} T0`);

  const events = [];
  const topicCounts = new Map();
  let checkedFrom = now;
  for (let c = 0; c < MAX_CHUNKS && events.length < TARGET; c++) {
    const end = checkedFrom;
    const start = Math.max(0, end - 199);
    const logs = await provider.getLogs({ address: STAKING, fromBlock: start, toBlock: end });
    for (const log of logs) {
      topicCounts.set(log.topics[0], (topicCounts.get(log.topics[0]) ?? 0) + 1);
      const name = TOPIC_TO_NAME.get(log.topics[0]);
      if (name) {
        // (address indexed user, uint256 amount) shape
        const user = `0x${String(log.topics[1] ?? '').slice(-40)}`;
        let amount = 0n;
        try { amount = BigInt(log.data); } catch { /* ignore */ }
        events.push({ name, user, amount, tx: log.transactionHash, block: log.blockNumber });
      }
    }
    checkedFrom = start - 1;
    if (logs.length === 0) await sleep(80);
  }
  console.log(`\nscanned back to block ${checkedFrom + 1} (${now - checkedFrom} blocks)`);
  console.log('topic0 stats:');
  for (const [t, n] of [...topicCounts.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${t}  ${TOPIC_TO_NAME.get(t) ?? '(unknown)'}  x${n}`);
  }

  // Newest first; take TARGET most recent.
  events.sort((a, b) => b.block - a.block);
  const last = events.slice(0, TARGET);
  console.log(`\nlast ${last.length} stake/unstake events (newest first):`);
  // Fetch timestamps (few, sequential is fine).
  for (const e of last) {
    const blk = await provider.getBlock(e.block);
    const t0 = Number(ethers.formatEther(e.amount));
    const eth = t0 * price;
    const when = new Date(Number(blk.timestamp) * 1000).toISOString().slice(0, 19).replace('T', ' ');
    const flag = eth > 1 ? ' >1 ETH' : '';
    console.log(`${when} UTC | blk ${e.block} | ${e.name.padEnd(9)} | ${t0.toLocaleString('en-US', { maximumFractionDigits: 0 }).padStart(14)} T0 | ${eth.toFixed(4)} ETH${flag} | ${e.user} | ${e.tx}`);
    await sleep(60);
  }
  const stakes = last.filter((e) => /stake/i.test(e.name) && !/unstake/i.test(e.name));
  const unstakes = last.filter((e) => /unstake/i.test(e.name));
  const sum = (arr) => arr.reduce((s, e) => s + Number(ethers.formatEther(e.amount)) * price, 0);
  console.log(`\nsummary: ${stakes.length} stake (${sum(stakes).toFixed(2)} ETH) | ${unstakes.length} unstake (${sum(unstakes).toFixed(2)} ETH) | net ${(sum(stakes) - sum(unstakes)).toFixed(2)} ETH`);
  const over1 = last.filter((e) => Number(ethers.formatEther(e.amount)) * price > 1);
  console.log(`events >1 ETH in value: ${over1.length}/${last.length}`);
}

main().catch((e) => { console.error('ERR', e.message); process.exit(1); });
