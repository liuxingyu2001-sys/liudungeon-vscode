import { strict as assert } from 'node:assert';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { URI } from 'vscode-uri';

// Load the real activation code with a minimal VS Code workspace and a recording client.
const result = await build({
  entryPoints: ['src/client/extension.ts'], write: false, bundle: true, platform: 'node',
  external: ['vscode', 'vscode-languageclient/node'], format: 'cjs',
});
const standard = URI.file('/root/dungeons/test/buffs.yml');
const other = URI.file('/root/custom/buffs.yml');
const room = URI.file('/root/room-library/set/room.yml');
const events = [];
const handlers = {};
const warnings = [];
let read = async uri => Buffer.from(uri.path);
let cap = false;
let customPresent = true;
let calls = 0;
const workspace = {
  getConfiguration: () => ({ get: () => true }),
  getWorkspaceFolder: uri => !customPresent && uri.path === other.path ? undefined : ({}),
  onDidChangeWorkspaceFolders: fn => { handlers.folders = fn; },
  async findFiles(include, exclude, limit) {
    calls++;
    for (const file of ['buffs.yml', 'plugin.yml', 'functions.js', 'chest_rewards.yml', 'room.yml']) {
      assert.ok(include.includes(file));
    }
    assert.ok(exclude.includes('node_modules'));
    if (cap) return Array(limit).fill(standard);
    if (limit === 4001) {
      assert.ok(include.includes('room-library'));
      return [standard, room];
    }
    assert.equal(limit, 2001);
    assert.ok(exclude.includes('dungeons'));
    if (!customPresent) return [];
    return [other, standard, URI.file('/root/node_modules/example/buffs.yml')];
  },
  createFileSystemWatcher(pattern) {
    assert.ok(pattern.includes('buffs.yml') && pattern.includes('functions.js'));
    return {
      onDidChange: fn => { handlers.change = fn; },
      onDidCreate: fn => { handlers.create = fn; },
      onDidDelete: fn => { handlers.delete = fn; },
    };
  },
  onDidSaveTextDocument: fn => { handlers.save = fn; },
  fs: {
    readFile: uri => read(uri),
    createDirectory: async () => { throw new Error('skip writing type declarations'); },
  },
};
const vscode = {
  workspace, Uri: { joinPath: () => ({}) },
  commands: { registerCommand: (name, fn) => { handlers[name] = fn; } },
  window: {
    createOutputChannel: () => ({ appendLine: text => warnings.push(text) }),
    showInformationMessage: () => {},
  },
};
class LanguageClient {
  async start() {}
  async stop() {}
  async sendNotification(name, payload) { events.push({ name, payload }); }
}
const require = createRequire(import.meta.url);
const mod = {};
new Function('module', 'require', result.outputFiles[0].text)(mod, name => {
  if (name === 'vscode') return vscode;
  if (name === 'vscode-languageclient/node') return { LanguageClient, TransportKind: { ipc: 1 } };
  return require(name);
});
const context = { subscriptions: [], asAbsolutePath: s => s };
await mod.exports.activate(context);
assert.equal(calls, 2);
assert.deepEqual(events[0].payload.files.map(f => f.uri), [standard, room, other].map(u => u.toString()));
await handlers.create(other);
await handlers.save({ uri: room, getText: () => 'saved' });
assert.equal(events.at(-1).payload.text, 'saved');
let resolve;
read = () => new Promise(done => { resolve = done; });
const slow = handlers.change(other);
await handlers.delete(other);
resolve(Buffer.from('stale'));
await slow;
assert.equal(events.at(-1).name, 'liudungeon/fileDeleted');
// A read begun before manual reload must not overwrite the replacement snapshot.
const preScan = handlers.change(other);
read = async uri => Buffer.from('fresh ' + uri.path);
await handlers['liudungeon.reloadIndex']();
resolve(Buffer.from('before rescan'));
await preScan;
assert.equal(events.at(-1).name, 'liudungeon/loadWorkspace');
assert.equal(events.at(-1).payload.files.at(-1).text, 'fresh ' + other.path);
customPresent = false;
await handlers.folders({ added: [], removed: [{ uri: other }] });
assert.equal(events.at(-1).payload.files.length, 2);
const published = events.length;
await handlers.change(other);
assert.equal(events.length, published);
// Adding a root while an earlier rescan is reading must queue a new snapshot.
let unblock;
read = uri => uri.path === standard.path
  ? new Promise(done => { unblock = done; }) : Promise.resolve(Buffer.from('ok'));
const refresh = handlers['liudungeon.reloadIndex']();
while (!unblock) await new Promise(resolve => setImmediate(resolve));
customPresent = true;
read = async () => Buffer.from('new root');
const addRoot = handlers.folders({ added: [{ uri: other }], removed: [] });
unblock(Buffer.from('old root'));
await Promise.all([refresh, addRoot]);
assert.equal(events.at(-1).payload.files.length, 3);
assert.equal(events.at(-1).payload.files.at(-1).text, 'new root');
// A save and a delete during the same scan are folded into its one notification.
const beforeScan = events.length;
let finishRead;
read = uri => uri.path === other.path
  ? new Promise(done => { finishRead = done; }) : Promise.resolve(Buffer.from('old'));
const manual = handlers['liudungeon.reloadIndex']();
while (!finishRead) await new Promise(resolve => setImmediate(resolve));
await handlers.save({ uri: other, getText: () => 'saved while scanning' });
await handlers.delete(room);
finishRead(Buffer.from('stale'));
await manual;
assert.equal(events.length, beforeScan + 1);
assert.deepEqual(events.at(-1).payload.files.map(f => f.text), ['old', 'saved while scanning']);
// Late events from an earlier activation must not write through the new client.
read = () => new Promise(done => { resolve = done; });
const retired = handlers.change(other);
await mod.exports.deactivate();
cap = true;
read = async () => Buffer.from('ok');
await mod.exports.activate(context);
const beforeLate = events.length;
resolve(Buffer.from('retired'));
await retired;
assert.equal(events.length, beforeLate);
assert.equal(events.at(-1).payload.files.length, 1);
assert.equal(warnings.filter(s => s.includes('未索引')).length, 2);
await mod.exports.deactivate();
console.log('Workspace scan, mixed paths, caps, save/delete, delayed reads, multi-root reloads and activation isolation passed');
