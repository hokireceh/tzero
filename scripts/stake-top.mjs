// One-off: top stakers of the $T0 staking contract since T0 deployed.
// Read-only. Binary-searches T0 deployment, then scans Staked/Unstaked
// events in 200-block chunks (concurrency 4, retry 3x). Writes top list to
// /tmp/stake-top.json and prints it.
import { ethers } from 'ethers';
import { writeFileSync } from 'node:fs';

const RPC = 'https://sepolia.base.org';
const STAKING = '0x221De22612E65093Fc43164dae84fa6Bd79E6239';
const T0 = '0x15522727F10Ea666Ebb4fD4c23B394580F10FED4';
const STAKED = ethers.id('Staked(address,uint256)');
const UNSTAKED = ethers.id('Unstaked(address,uint256)');
const CONCURRENCY = 4;
const RETRY = 3;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function deployBlock(provider, addr) {
  const now = await provider.getBlockNumber();
  let lo = 0, hi = now;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const code = await provider.getCode(addr, mid);
    if (code === '0x') lo = mid + 1; else hi = mid;
  }
  return lo;
}

async function getLogsRetry(provider, filter) {
  for (let i = 0; i < RETRY; i++) {
    try { return await provider.getLogs(filter); } catch (e) {
      if (i === RETRY - 1) throw e;
      await sleep(500 * (i + 1));
    }
  }
}

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC);
  const now = await provider.getBlockNumber();
  const t0Deploy = await deployBlock(provider, T0);
  const t0Blk = await provider.getBlock(t0Deploy);
  console.log(`T0 deployed block ${t0Deploy} = ${new Date(Number(t0Blk.timestamp) * 1000).toISOString()}`);
  console.log(`scanning ${t0Deploy}..${now} (${((now - t0Deploy) / 200).toFixed(0)} chunks)`);

  const net = new Map(); // user -> BigInt net staked
  let grossStaked = 0n, grossUnstaked = 0n, nStaked = 0, nUnstaked = 0;
  const chunks = [];
  for (let s = t0Deploy; s <= now; s += 200) chunks.push([s, Math.min(s + 199, now)]);

  let done = 0;
  const t0 = Date.now();
  for (let i = 0; i < chunks.length; i += CONCURRENCY) {
    const batch = chunks.slice(i, i + CONCURRENCY);
    const results = await Promise.all(batch.map(async ([from, to]) => {
      const logs = await getLogsRetry(provider, { address: STAKING, topics: [[STAKED, UNSTAKED]], fromBlock: from, toBlock: to });
      return logs;
    }));
    for (const logs of results) {
      for (const log of logs) {
        const user = `0x${String(log.topics[1] ?? '').slice(-40)}`.toLowerCase();
        const amt = BigInt(log.data);
        if (log.topics[0] === STAKED) { grossStaked += amt; nStaked++; net.set(user, (net.get(user) ?? 0n) + amt); }
        else { grossUnstaked += amt; nUnstaked++; net.set(user, (net.get(user) ?? 0n) - amt); }
      }
    }
    done += batch.length;
    if (done % 1000 === 0) console.log(`  ${done}/${chunks.length} chunks, ${((Date.now() - t0) / 1000).toFixed(0)}s, gross staked ${ethers.formatEther(grossStaked)} T0`);
    await sleep(120);
  }

  const staking = new ethers.Contract(STAKING, ['function totalStaked() view returns (uint256)'], provider);
  const totalStaked = await staking.totalStaked();
  const top = [...net.entries()]
    .map(([user, amt]) => ({ user, t0: Number(ethers.formatEther(amt)) }))
    .filter((x) => x.t0 > 0)
    .sort((a, b) => b.t0 - a.t0);
  const accounted = grossStaked - grossUnstaked;
  console.log(`\nstake events: ${nStaked}, unstake events: ${nUnstaked}`);
  console.log(`gross staked: ${ethers.formatEther(grossStaked)} T0 | gross unstaked: ${ethers.formatEther(grossUnstaked)} T0`);
  console.log(`net from events: ${ethers.formatEther(accounted)} T0 | totalStaked on-chain: ${ethers.formatEther(totalStaked)} T0 | coverage ${(Number(accounted) / Number(ethers.formatEther(totalStaked)) * 100).toFixed(2)}%`);
  console.log(`distinct stakers: ${top.length} | top 20:`);
  const total = Number(ethers.formatEther(totalStaked));
  top.slice(0, 20).forEach((x, i) => {
    console.log(`  #${i + 1} ${x.user}  ${x.t0.toLocaleString('en-US', { maximumFractionDigits: 0 })} T0  (${(x.t0 / total * 100).toFixed(2)}% pool)`);
  });
  const top10share = top.slice(0, 10).reduce((s, x) => s + x.t0, 0) / total * 100;
  console.log(`top-10 share of pool: ${top10share.toFixed(2)}%`);
  writeFileSync('/tmp/stake-top.json', JSON.stringify({ totalStaked: ethers.formatEther(totalStaked), coverage: Number(accounted) / total, top: top.slice(0, 50) }, null, 2));
  console.log('wrote /tmp/stake-top.json');
}

main().catch((e) => { console.error('ERR', e.message); process.exit(1); });
