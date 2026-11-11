// Faucet — links only. There is NO faucet endpoint in the Tzero app.
// The frontend only links out to third-party faucets. This module only
// returns those links; it never automates a claim anywhere.
export const FAUCETS = Object.freeze([
  {
    name: 'Sepolia PoW Faucet (pk910)',
    url: 'https://sepolia-faucet.pk910.de/#/',
    note: 'User’s Sepolia source (2026-11-11). Browser PoW mining, address only, no login; captcha to start. Live config verified 2026-11-11: minClaim 0.05 ETH, maxClaim 2.5 ETH, session 24h, mining window 12h. Mine per wallet in its own session — do not run many sessions at once from one IP (faucet hashrate/IP limits).',
  },
  {
    name: 'Coinbase CDP Faucet',
    url: 'https://portal.cdp.coinbase.com/products/faucet',
    note: 'Base Sepolia test ETH',
  },
  {
    name: 'Superchain Faucet',
    url: 'https://console.optimism.io/faucet',
    note: 'Optimism Superchain faucet',
  },
  {
    name: 'Alchemy Base Sepolia Faucet',
    url: 'https://www.alchemy.com/faucets/base-sepolia',
    note: 'One of the faucets was observed to require 0.001 ETH on mainnet',
  },
]);

export function listFaucets() {
  return FAUCETS.map((f) => ({ ...f }));
}
