/**
 * 扩展主进程：
 *   1. 启动语言服务（out/server/server.js），负责补全 / 悬停 / 诊断
 *   2. 把工作区里的副本配置文件读出来推给语言服务（远端工作区也能用）
 *   3. 监听文件变化，保持引用索引最新
 *   4. 生成 liudungeon.d.ts 类型声明，让 VS Code 自带的 JS 语言服务
 *      也能在 functions.js 里给出 action.* / dungeon.* 的类型提示
 */
import * as vscode from 'vscode';
import * as path from 'node:path';
import {
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
  TransportKind,
} from 'vscode-languageclient/node';
import { findWorkspaceFiles, isWorkspaceFile, WATCH_GLOB } from '../shared/workspace-files';
import { buildDts } from './dts';

let client: LanguageClient | undefined;

/** 只在这些目录下接管 yml（副本配置目录）。 */
const DUNGEON_GLOB = '**/{dungeons,liudungeon,room-library}/**/*.{yml,yaml}';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const output = vscode.window.createOutputChannel('LiuDungeon');
  context.subscriptions.push(output);

  const cfg = vscode.workspace.getConfiguration('liudungeon');
  if (cfg.get<boolean>('enable') === false) {
    output.appendLine('语言服务已按配置关闭（liudungeon.enable = false）。');
    return;
  }

  // ---- 1. 语言服务 ----
  const serverModule = context.asAbsolutePath(path.join('out', 'server', 'server.js'));
  const serverOptions: ServerOptions = {
    run: { module: serverModule, transport: TransportKind.ipc },
    debug: {
      module: serverModule,
      transport: TransportKind.ipc,
      options: { execArgv: ['--nolazy', '--inspect=6010'] },
    },
  };

  // 只接管副本目录里的文件：不抢 redhat.vscode-yaml 对普通 yml 的补全
  const clientOptions: LanguageClientOptions = {
    documentSelector: [
      { scheme: 'file', language: 'yaml', pattern: DUNGEON_GLOB },
      { scheme: 'untitled', language: 'yaml' },
      { scheme: 'file', language: 'javascript', pattern: '**/functions.js' },
      { scheme: 'untitled', language: 'javascript' },
      { scheme: 'file', language: 'liudungeon' },
      { scheme: 'vscode-remote', language: 'yaml', pattern: DUNGEON_GLOB },
      { scheme: 'vscode-remote', language: 'javascript', pattern: '**/functions.js' },
    ],
    outputChannel: output,
  };

  client = new LanguageClient('liudungeon', 'LiuDungeon 脚本支持', serverOptions, clientOptions);
  const current = client;
  await current.start();
  if (client !== current) return;
  output.appendLine('LiuDungeon 语言服务已启动。');

  // ---- 2. 推送工作区文件 ----
  // 初次扫描与手动重扫时暂存变更，避免扫描快照覆盖刚保存或删除的文件。
  type FileUpdate = { uri: string; text?: string };
  let changes: Map<string, FileUpdate> | undefined;
  const reads = new Map<string, symbol>();
  const publish = async (update: FileUpdate) => {
    if (client !== current) return;
    if (changes) {
      changes.set(update.uri, update);
      return;
    }
    const method = update.text === undefined ? 'liudungeon/fileDeleted' : 'liudungeon/fileChanged';
    await current.sendNotification(method, update);
  };
  let scanning: Promise<void> | undefined;
  let rescan = false;
  const runScans = async () => {
    do {
      rescan = false;
      // 新快照优先于重扫开始前发出的旧读取。
      reads.clear();
      const updates = new Map<string, FileUpdate>();
      changes = updates;
      try {
        const files = await collectWorkspaceFiles(output, () => rescan || client !== current);
        if (client !== current) return;
        if (!rescan) {
          // 扫描期间的保存和删除直接并入快照，不对每个变化都重建整个索引。
          const snapshot = new Map(files.map(file => [file.uri, file]));
          for (const update of updates.values()) {
            if (update.text === undefined) snapshot.delete(update.uri);
            else snapshot.set(update.uri, { uri: update.uri, text: update.text });
          }
          updates.clear();
          await current.sendNotification('liudungeon/loadWorkspace', { files: [...snapshot.values()] });
          output.appendLine(`已同步 ${snapshot.size} 个副本配置文件给语言服务。`);
        }
      } catch (error) {
        if (!rescan) throw error;
      } finally {
        changes = undefined;
        if (!rescan) await Promise.all([...updates.values()].map(publish));
      }
    } while (rescan && client === current);
  };
  const push = () => {
    if (client !== current) return Promise.resolve();
    if (scanning) {
      rescan = true;
      return scanning;
    }
    scanning = runScans().finally(() => { scanning = undefined; });
    return scanning;
  };

  // ---- 3. 文件变化 ----
  const watcher = vscode.workspace.createFileSystemWatcher(WATCH_GLOB);
  const onChange = async (uri: vscode.Uri) => {
    if (client !== current || !vscode.workspace.getWorkspaceFolder(uri) || !isWorkspaceFile(uri.path)) return;
    const key = uri.toString();
    const token = Symbol();
    reads.set(key, token);
    try {
      const bytes = await vscode.workspace.fs.readFile(uri);
      if (reads.get(key) === token) {
        await publish({ uri: key, text: new TextDecoder('utf-8').decode(bytes) });
      }
    } catch (error) {
      if (reads.get(key) !== token || client !== current) return;
      if (error instanceof vscode.FileSystemError && error.code === 'FileNotFound') {
        await publish({ uri: key });
      } else {
        output.appendLine(`更新索引失败 ${key} ${String(error)}`);
      }
    } finally {
      if (reads.get(key) === token) reads.delete(key);
    }
  };
  watcher.onDidChange(onChange);
  watcher.onDidCreate(onChange);
  watcher.onDidDelete(async (uri) => {
    if (!isWorkspaceFile(uri.path)) return;
    reads.delete(uri.toString());
    await publish({ uri: uri.toString() });
  });
  context.subscriptions.push(watcher);
  context.subscriptions.push(vscode.workspace.onDidSaveTextDocument(async (doc) => {
    if (!vscode.workspace.getWorkspaceFolder(doc.uri) || !isWorkspaceFile(doc.uri.path)) return;
    reads.delete(doc.uri.toString());
    await publish({ uri: doc.uri.toString(), text: doc.getText() });
  }));
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(async () => {
    try {
      await push();
    } catch (error) {
      output.appendLine(`工作区目录变化后重建索引失败 ${String(error)}`);
    }
  }));
  await push();
  if (client !== current) return;

  // ---- 4. 类型声明（给 VS Code 自带的 JS 智能提示用）----
  // 写到扩展自己的 globalStorage，绝不往工作区里丢 jsconfig.json / .liudungeon：
  // 那会在别人的仓库里留下未跟踪文件（踩过一次），而 VS Code 对 .d.ts 的自动加载
  // 本来就是全局的 —— 放哪儿都能被 JS 语言服务读到。
  const dts = await writeDts(context);
  if (dts) {
    output.appendLine(`已生成类型声明：${dts}`);
    await removeLegacyWorkspaceArtifacts();
  }

  // ---- 5. 命令 ----
  context.subscriptions.push(
    vscode.commands.registerCommand('liudungeon.reloadIndex', async () => {
      await push();
      vscode.window.showInformationMessage('LiuDungeon：副本索引已重建。');
    }),
    vscode.commands.registerCommand('liudungeon.openDocs', async () => {
      const pick = await vscode.window.showQuickPick(
        [
          { label: '脚本开发指南（action.* / dungeon.* 全量）', file: '07-脚本开发指南.md' },
          { label: '随机地牢与无限闯关', file: '06-配置文件详解/13-随机地牢.md' },
          { label: '配置文件详解（各 yml 键名）', file: '06-配置文件详解.md' },
          { label: '指令手册', file: '04-指令手册.md' },
          { label: '排错与常见问题', file: '10-排错与常见问题.md' },
          { label: '游戏内编辑模式', file: '12-游戏内编辑模式.md' },
        ],
        { title: '打开哪一章文档？' },
      );
      if (!pick) return;
      const local = vscode.Uri.joinPath(context.extensionUri, 'docs', pick.file);
      try {
        await vscode.workspace.fs.stat(local);
        await vscode.commands.executeCommand('markdown.showPreview', local);
        return;
      } catch {
        // 扩展内没带文档时给出在线地址
      }
      const folders = vscode.workspace.workspaceFolders ?? [];
      for (const folder of folders) {
        const guess = vscode.Uri.joinPath(folder.uri, 'docs', '05-使用说明', pick.file);
        try {
          await vscode.workspace.fs.stat(guess);
          await vscode.commands.executeCommand('markdown.showPreview', guess);
          return;
        } catch {
          continue;
        }
      }
      vscode.window.showWarningMessage(`没有在工作区里找到 ${pick.file}。`);
    }),
    vscode.commands.registerCommand('liudungeon.insertTemplate', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showWarningMessage('请先打开一个配置文件或脚本文件。');
        return;
      }
      const pick = await vscode.window.showQuickPick(
        [
          { label: 'rogue.yml：随机地牢与无限闯关', body: "enabled: true\nlibrary: stars\nsize: 17\nmain_rooms: 6\nbranches: 4\ngather_seconds: 3\nnatural_drops: false\nendless:\n  enabled: true\n  camp_seconds: 20\n  health_step: 15\n  damage_step: 5\n  scale_cap: 20\n  reward_floors: 1\n" },
          { label: 'room.yml：随机地牢房间模板', body: "type: FIGHT\nweight: 3\nlimit: 2\nexits: [N, E, S, W]\nrotations: [0, 90, 180, 270]\nsafe: {x: 0, z: 0}\nwaves:\n  first:\n    guard: {id: ZOMBIE, count: 1, level: 1, x: -4, z: 1}\n" },
          { label: 'scripts.yml：开场 + 通关结算', body: SNIPPET_SCRIPTS },
          { label: 'monsters.yml：两波（小怪 → Boss）', body: SNIPPET_MONSTERS },
          { label: 'functions.js：库函数骨架', body: SNIPPET_FUNCTIONS },
        ],
        { title: '插入哪份模板？' },
      );
      if (!pick) return;
      await editor.edit((b) => b.insert(editor.selection.active, pick.body));
    }),
  );
}

export async function deactivate(): Promise<void> {
  const retired = client;
  client = undefined;
  await retired?.stop();
}

// ==================================================================
//  工作区文件收集
// ==================================================================

async function collectWorkspaceFiles(output: vscode.OutputChannel, cancelled: () => boolean): Promise<Array<{ uri: string; text: string }>> {
  const uris = await findWorkspaceFiles<vscode.Uri>(
    (include, exclude, limit) => vscode.workspace.findFiles(include, exclude, limit),
    (message) => output.appendLine(message),
  );
  const out: Array<{ uri: string; text: string }> = [];
  for (let i = 0; i < uris.length && !cancelled(); i += 12) {
    const batch = await Promise.all(uris.slice(i, i + 12).map(async (uri) => {
      try {
        const bytes = await vscode.workspace.fs.readFile(uri);
        return { uri: uri.toString(), text: new TextDecoder('utf-8').decode(bytes) };
      } catch {
        return undefined;
      }
    }));
    for (const file of batch) if (file) out.push(file);
  }
  return out;
}

// ==================================================================
//  类型声明
// ==================================================================

async function writeDts(context: vscode.ExtensionContext): Promise<string | undefined> {
  const dir = context.globalStorageUri;
  const file = vscode.Uri.joinPath(dir, 'liudungeon.d.ts');
  try {
    await vscode.workspace.fs.createDirectory(dir);
    await vscode.workspace.fs.writeFile(file, new TextEncoder().encode(buildDts()));
    return file.fsPath;
  } catch {
    return undefined;
  }
}

/**
 * 清掉早期版本遗留在工作区根目录的两个文件。
 *
 * 只在内容确实是本扩展生成的时候删，避免误删用户自己的 jsconfig.json。
 */
async function removeLegacyWorkspaceArtifacts(): Promise<void> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  for (const folder of folders) {
    const jsconfig = vscode.Uri.joinPath(folder.uri, 'jsconfig.json');
    try {
      const text = new TextDecoder('utf-8').decode(await vscode.workspace.fs.readFile(jsconfig));
      const parsed = JSON.parse(text.replace(/^\s*\/\/.*$/gm, '')) as {
        include?: string[];
      };
      const generated =
        Array.isArray(parsed.include) &&
        parsed.include.length === 1 &&
        parsed.include[0].includes('.liudungeon');
      if (generated) await vscode.workspace.fs.delete(jsconfig);
    } catch {
      // 不存在或不是我们生成的，忽略
    }

    const legacyDir = vscode.Uri.joinPath(folder.uri, '.liudungeon');
    const legacyDts = vscode.Uri.joinPath(legacyDir, 'liudungeon.d.ts');
    try {
      const text = new TextDecoder('utf-8').decode(await vscode.workspace.fs.readFile(legacyDts));
      if (text.includes('由 LiuDungeon 脚本支持扩展自动生成')) {
        await vscode.workspace.fs.delete(legacyDir, { recursive: true });
      }
    } catch {
      // 同上
    }
  }
}

// ==================================================================
//  插入模板
// ==================================================================

const SNIPPET_SCRIPTS = `# 生命周期脚本；只有 complete 里的发奖是"必须"的，其余是提示语
# 写法：|- 块里一行一条语句、行尾加分号；块里是纯 JS，注释要用 //（写 YAML 的 # 会报错）
start: |-
  action.title('@all', '&6副本名', '&7消灭所有敌人');

complete: |-
  action.title('@all', '&a&l通关！', '&7奖励已发放');
  action.grant_reward('@all', '通关奖励');
  action.wait('3秒');
  action.exit_dungeon();

fail: |-
  action.title('@all', '&c挑战失败', '&7再接再厉');
`;

const SNIPPET_MONSTERS = `groups:
  wave_1:
    spawn_timing:
      type: AUTO_START
    monsters:
      - id: Zombie
        location: '0,64,-10'
        amount: 3
        level: 1

  boss:
    spawn_timing:
      type: TRIGGERED
    trigger_group: wave_1
    on_end: action.complete_dungeon()
    monsters:
      - id: Husk
        location: '0,64,-20'
        amount: 1
        level: 5
        boss: true
`;

const SNIPPET_FUNCTIONS = `/**
 * 脚本函数库：这里的函数会被同副本的脚本按名字直接调用。
 * 参数里的 d 是 dungeon 对象，a 是 action 对象（调用时自己传进来）。
 */
function 是否清完(d) {
    return d.getTotalAliveMonsters() <= 0
}
`;
