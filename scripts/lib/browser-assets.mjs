import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative, posix } from 'node:path';

// A shared revision covers entry modules and their imports, including modulepreload.
export async function versionBrowserAssets(root) {
  const files = await readdir(root, { recursive: true, withFileTypes: true });
  const assets = new Map();
  const pages = [];
  for (const file of files) {
    if (!file.isFile() || file.name === '_worker.js') continue;
    const path = relative(root, join(file.parentPath, file.name)).split(/[/\\]/).join('/');
    if (path.endsWith('.html')) pages.push(path);
    else if (/\.(?:m?js|css|svg)$/.test(path)) assets.set(path, await readFile(join(root, path), 'utf8'));
  }
  const hash = createHash('sha256');
  for (const key of [...assets.keys()].sort()) hash.update(key).update('\0').update(assets.get(key)).update('\0');
  const rev = hash.digest('hex').slice(0, 16);
  async function rewrite(path, source, pattern) {
    const result = source.replace(pattern, (match, prefix, quote, url) => {
      const target = posix.resolve('/', posix.dirname(path), url).slice(1);
      return assets.has(target) ? prefix + quote + url + '?v=' + rev + quote : match;
    });
    if (result !== source) await writeFile(join(root, path), result);
  }
  for (const page of pages) {
    await rewrite(page, await readFile(join(root, page), 'utf8'), /(\b(?:src|href)=)(["'])([\w./-]+\.(?:m?js|css|svg))\2/g);
  }
  for (const [path, source] of assets) {
    if (/\.m?js$/.test(path) && !path.endsWith('.min.js')) {
      await rewrite(path, source, /()(\x22|')((?:\.\.?\/|\/)[\w./-]+\.m?js)\2/g);
    }
  }
}
