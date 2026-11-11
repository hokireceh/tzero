// Prepare one token draft: upload its image + metadata to Tzero and
// print the metadata URI as JSON. The draft can then be queued in
// state/gb-queue.json for the auto-start loop.
// Usage:
//   node scripts/prepare-token.mjs --name NAME --symbol SYM --image <path> [--description "..."]
// Prints: {"name","symbol","imageUrl","uri","description"}
import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { uploadImage, uploadMetadata } from '../src/tzero/upload.mjs';

const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--name') out.name = argv[++i];
    else if (argv[i] === '--symbol') out.symbol = argv[++i];
    else if (argv[i] === '--image') out.image = argv[++i];
    else if (argv[i] === '--description') out.description = argv[++i];
    else throw new Error(`unknown arg: ${argv[i]}`);
  }
  if (!out.name || !out.symbol || !out.image) {
    throw new Error('usage: prepare-token.mjs --name NAME --symbol SYM --image <path> [--description "..."]');
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const mime = MIME[extname(args.image).toLowerCase()];
  if (!mime) throw new Error(`unsupported image extension: ${args.image}`);
  const file = readFileSync(args.image);
  const img = await uploadImage(file, mime);
  if (!img?.url) throw new Error(`image upload failed: ${JSON.stringify(img).slice(0, 200)}`);
  const meta = await uploadMetadata({
    name: args.name,
    symbol: args.symbol,
    image: img.url,
    description: args.description ?? '',
    website: '',
    x: '',
    telegram: '',
  });
  if (!meta?.url) throw new Error(`metadata upload failed: ${JSON.stringify(meta).slice(0, 200)}`);
  // Verify the metadata JSON is retrievable before reporting success.
  const check = await (await fetch(meta.url)).json();
  if (check?.name !== args.name || check?.symbol !== args.symbol) {
    throw new Error(`metadata verification failed: ${JSON.stringify(check).slice(0, 200)}`);
  }
  // eslint-disable-next-line no-console
  console.log(JSON.stringify({
    name: args.name,
    symbol: args.symbol,
    imageUrl: img.url,
    uri: meta.url,
    description: args.description ?? '',
  }));
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(`prepare-token failed: ${err.message}`);
  process.exit(1);
});
