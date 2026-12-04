import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { readMarketArchive } from './market-snapshot.mjs';

const [input, output] = process.argv.slice(2);
if (!input || !output) throw new Error('Usage: node build-market-snapshot.mjs <FtShare archive directory> <private output>');
const snapshot = await readMarketArchive(resolve(input));
await mkdir(dirname(resolve(output)), { recursive: true });
const temporary = output + '.' + process.pid + '.tmp';
await writeFile(temporary, JSON.stringify(snapshot), { mode: 0o600 });
await rename(temporary, output);
console.log(JSON.stringify(snapshot.source));
