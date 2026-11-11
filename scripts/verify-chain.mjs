// Verify on-chain constants — READ-ONLY.
// Usage: npm run verify-chain   (or: node scripts/verify-chain.mjs)
// Reads CREATION_FEE, VIRTUAL_NATIVE, VIRTUAL_TOKEN, GRADUATION_FEE_BPS,
// CURVE_SUPPLY, LP_SUPPLY from the launchpad, plus $T0 metadata and
// totalStaked. Prints raw values; never writes. Exits non-zero on failure.
import { ethers } from 'ethers';
import { CONTRACTS } from '../src/tzero/config.mjs';
import {
  assertProviderChain,
  getFactoryInfo,
  getLaunchpadConstants,
  getProvider,
  getSplitterDev,
  getStaking,
  getStakingToken,
  getTokenMeta,
} from '../src/tzero/chain.mjs';

const provider = getProvider();
await assertProviderChain(provider);

const constants = await getLaunchpadConstants(provider);
// eslint-disable-next-line no-console
console.log('Launchpad constants (Base Sepolia):');
for (const [key, value] of Object.entries(constants)) {
  // eslint-disable-next-line no-console
  console.log(`  ${key} = ${value.toString()}${key === 'creationFee' ? ` (${ethers.formatEther(value)} ETH)` : ''}`);
}

const t0 = await getTokenMeta(provider, CONTRACTS.t0Token);
// eslint-disable-next-line no-console
console.log(`$T0: name=${t0.name} symbol=${t0.symbol} decimals=${t0.decimals} totalSupply=${t0.totalSupply}`);

const staking = await getStaking(provider);
// eslint-disable-next-line no-console
console.log(`Staking totalStaked = ${staking.totalStaked} (${ethers.formatEther(staking.totalStaked)} $T0)`);

const factoryInfo = await getFactoryInfo(provider);
// eslint-disable-next-line no-console
console.log(`Factory: WNATIVE=${factoryInfo.wnative} launchpad=${factoryInfo.launchpad} pairT0=${factoryInfo.pairT0}`);
// eslint-disable-next-line no-console
console.log(`Splitter dev = ${await getSplitterDev(provider)}`);
// eslint-disable-next-line no-console
console.log(`Staking t0() = ${await getStakingToken(provider)}`);
