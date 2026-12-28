/** 副本内容只用于区分插件根配置，不含根目录也可能出现的文件。 */
export const DUNGEON_CONTENT_FILES: readonly string[] = [
  'rogue.yml', 'tower.yml', 'monsters.yml', 'zones.yml', 'stages.yml', 'interacts.yml',
  'obstacles.yml', 'tasks.yml', 'rewards.yml', 'buffs.yml', 'chest_rewards.yml',
  'scripts.yml', 'functions.js',
];

// plugin.yml 用于区分源码 resources 下的主配置与副本配置。
export const WORKSPACE_FILES = new Set([
  ...DUNGEON_CONTENT_FILES, 'config.yml', 'room.yml', 'gui.yml', 'plugin.yml',
]);
export const WATCH_GLOB = '**/{' + [...WORKSPACE_FILES].join(',') + '}';
const STANDARD = ['dungeons', 'liudungeon', 'room-library'];
const STANDARD_GLOB = '**/{' + STANDARD.join(',') + '}/' + WATCH_GLOB;
const EXCLUDE = '**/node_modules/**';
// 避免数千个标准文件占满自定义目录的配额。
const CUSTOM_EXCLUDE = '**/{node_modules,' + STANDARD.join(',') + '}/**';

export function isWorkspaceFile(path: string): boolean {
  return !path.split('/').includes('node_modules') && WORKSPACE_FILES.has(path.slice(path.lastIndexOf('/') + 1));
}

export async function findWorkspaceFiles<T extends { path: string; toString(): string }>(
  find: (include: string, exclude: string, limit: number) => Thenable<T[]>,
  warn: (message: string) => void,
): Promise<T[]> {
  const [standard, custom] = await Promise.all([
    find(STANDARD_GLOB, EXCLUDE, 4001),
    find(WATCH_GLOB, CUSTOM_EXCLUDE, 2001),
  ]);
  if (standard.length > 4000) warn('标准副本配置超过 4000 个，部分文件未索引。');
  if (custom.length > 2000) warn('自定义目录配置超过 2000 个，部分文件未索引。');
  const unique = new Map<string, T>();
  for (const uri of [...standard.slice(0, 4000), ...custom.slice(0, 2000)]) {
    if (isWorkspaceFile(uri.path)) unique.set(uri.toString(), uri);
  }
  return [...unique.values()];
}
