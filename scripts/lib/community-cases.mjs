import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createEngine } from '../../cases/workbench/src/engine.js';
import { canContribute, readCaseMetadata, validateCaseSlug } from '../../cases/workbench/public/case-export.js';
import { requireViewConfig } from '../../cases/workbench/public/view-config.js';

async function readCaseFile(path, max, optional = false) {
  const info = await lstat(path).catch(error => {
    if (optional && error.code === 'ENOENT') return;
    throw error;
  });
  if (!info) return;
  if (!info.isFile() || info.size > max) throw new Error('无效或过大的案例文件 ' + path);
  return readFile(path, 'utf8');
}

function legacyMetadata(markdown) {
  const parts = markdown.trim().split(/\r?\n\s*\r?\n/);
  return { description: parts[1], author: /^作者 · ([^\r\n]+)$/.exec(parts[2] ?? '')?.[1] };
}

export async function loadCommunityCases(directory, builtInIds) {
  if (!(await lstat(directory)).isDirectory()) throw new Error('社区案例目录无效');
  const folders = (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'));
  const entries = [];
  let engine;
  for (const folder of folders) {
    if (!folder.isDirectory()) continue;
    const id = folder.name;
    const path = join(directory, id);
    const view = await readCaseFile(join(path, 'view.json'), 8192, true);
    if (view === undefined) continue;
    try {
      validateCaseSlug(id);
      if (builtInIds.has(id)) throw new Error('案例标识与内置案例重复');
      const config = requireViewConfig(JSON.parse(view));
      if (config.version !== 2) throw new Error('请使用当前工作台重新导出案例');
      const [readme, rawMetadata] = await Promise.all([
        readCaseFile(join(path, 'README.md'), 65536),
        readCaseFile(join(path, 'case.json'), 4096, true)
      ]);
      const { author, description } = readCaseMetadata(rawMetadata === undefined ? legacyMetadata(readme) : JSON.parse(rawMetadata));
      engine ??= await createEngine();
      const board = engine.resolve(config);
      if (!canContribute(board)) throw new Error('案例至少需要一张使用内置模拟样例的可用图表');
      entries.push({
        id, title: board.config.title, description, author, data: '模拟样例', dataKind: 'sample',
        entry: '/cases/' + id + '/', source: 'cases/' + id + '/', tags: [], kind: 'community', board
      });
    } catch (error) {
      throw new Error('案例 ' + id + '：' + error.message, { cause: error });
    }
  }
  return entries;
}
