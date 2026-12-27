/**
 * 诊断：把「改完没反应、日志也不报错」这类坑尽量提前指出来。
 *
 * 覆盖范围（全部基于插件源码的真实行为，不是风格建议）：
 *   1. action.xxx / dungeon.xxx 方法不存在（调用会抛 TypeError 被引擎吞掉）
 *   2. 参数个数不对
 *   3. 玩家选择器写了没实现的 @party / @party_others
 *   4. 文本占位符写错（{player_name} 这类不会替换，原样显示）
 *   5. function 作用域里引用 undefined 的怪物组 / 区域 / 奖励 / 点位 / 交互点 / 阶段
 *   6. scripts.yml 里未知的钩子名（写了不会执行）
 *   7. 脚本字段的排版（`|-` 块里不要写 YAML 的 `#`、整行被引号包住 = 什么都不做）
 *   8. 在有触发者的钩子里引用 __ 不存在的 __ player →
 *   9. 用了 dungeon.spawn（运行时读的是 world.spawn，写了等于没写）
 *  10. 同一文件里重复定义名字（YAML 后者覆盖前者）
 *  11. 引用了不存在的时间写法（3秒钟 这类会静默解析成 0）
 *  12. 条件里的中文词不在插件的替换表里 / 用了全角运算符（条件恒为 false，怪物永远不出来）
 */
import { Diagnostic, DiagnosticSeverity, Range } from 'vscode-languageserver';
import { parseDocument, Scalar, YAMLMap } from 'yaml';
import {
  ACTION_METHODS,
  ACTION_OVERLOADS,
  CONDITION_KEYWORDS,
  CONFIG_DATA,
  DEAD_HOOKS,
  DUNGEON_METHODS,
  DUNGEON_OVERLOADS,
  HOOK_NAMES,
  PLACEHOLDERS,
  SELECTORS,
  type ApiMethod,
} from './api-model';
import { IndexStore, RefKind, REF_LABEL } from './index-store';
import { kindOfJsMethod, refKindOfYamlKey } from './references';
import { linePaths } from './yaml-context';
import {
  CONFIG_FILE_BY_NAME,
  baseName,
  canonicalSpellings,
  schemaKeyFor,
  schemaLabel,
  keySpellings,
  nodePathMatches,
  offsetToLine,
  optionalContainerSegment,
  splitPath,
  type ConfigNode,
} from './yaml-shared';

export interface DiagnosticsOptions {
  unknownMethod: boolean;
  references: boolean;
  knownHooks: boolean;
  unknownKeys: boolean;
}

export interface DiagnosticsInput {
  filePath: string;
  text: string;
  index: IndexStore;
  options: DiagnosticsOptions;
}

const SEVERITY_WARN = DiagnosticSeverity.Warning;
const SEVERITY_INFO = DiagnosticSeverity.Information;
const SEVERITY_ERROR = DiagnosticSeverity.Error;

/** 合法的选择器首字母；用于快速筛出「参数是选择器」的调用。 */
const SELECTOR_LIKE = /^['"]@/;

export function computeDiagnostics(input: DiagnosticsInput): Diagnostic[] {
  const out: Diagnostic[] = [];
  // 这里要的是「用哪一份键名数据」而不是 basename：`config.yml` 有两份同名文件
  // （副本目录里的那份与 plugins/liudungeon/config.yml），键名毫无交集。
  // 用 basename 的后果是主配置走副本的键名表 —— 顶层补全给出 enable/world，
  // 并把 server-id / cross-server / statistics 全报成「插件不读的键」。
  const name = schemaKeyFor(input.filePath, input.index);
  const lines = input.text.split(/\r?\n/);
  const dir = input.index.dirForFile(input.filePath);
  const self = input.index.forFile(input.filePath);
  const isScriptsFile = name === 'scripts.yml';

  // ---------- 1~4、8、11：脚本片段级检查 ----------
  const scriptRanges = collectScriptRanges(name, lines);
  for (const r of scriptRanges) {
    out.push(...checkScriptRegion(input, r, dir, lines));
  }

  // ---------- 5：跨文件引用 ----------
  if (input.options.references && dir) {
    out.push(...checkReferences(input, dir, lines, self));
  }

  // ---------- 6、7：钩子名 ----------
  if (input.options.knownHooks && isScriptsFile) {
    out.push(...checkHooks(lines));
  }

  // ---------- 6b：插件根本不读的键（写错只会被静默忽略）----------
  if (input.options.unknownKeys) {
    out.push(...checkUnknownKeys(name, lines, scriptRanges));
    if (name === 'rogue.yml' || name === 'room.yml') out.push(...checkRogue(name, input.text));
    out.push(...checkContainerMixedWithRoot(name, lines, scriptRanges));
  }

  // ---------- 8b：条件里的中文词 / 全角符号（写错就是恒为 false 的静默失败）----------
  out.push(...checkConditionChinese(name, lines));

  // ---------- 9：dungeon 段里的 spawn（写错位置，运行时读的是 world.spawn）----------
  out.push(...checkSpawnKey(name, input.text));

  // ---------- 10：config.yml 的复活配置自相矛盾 / 开关组合 ----------
  if (name === 'config.yml') {
    out.push(...checkReviveConfig(input.text));
    out.push(...checkDungeonSwitches(input.text));
  }

  // ---------- 11：rewards.yml 的随机奖励结构 ----------
  if (name === 'rewards.yml') {
    out.push(...checkRewards(input.text));
  }

  // ---------- 11：重复定义 ----------
  if (input.options.references && self) {
    out.push(...checkDuplicateNames(self, lines));
  }

  return out;
}

// ==================================================================
//  哪些区域是脚本
// ==================================================================

interface Region {
  /** 0 基起止行（含）。 */
  start: number;
  end: number;
  /** 该区域是否属于 scripts.yml 的某个钩子（用于 player 可用性判断）。 */
  hook?: string;
  /** 值是块标量（`键: |-` 下面的多行脚本）—— 块里是纯 JS，YAML 的规则全不适用。 */
  blockScalar?: boolean;
}

/** 键/钩子这一行的值是不是块标量。 */
function isBlockScalarKeyLine(line: string): boolean {
  return /:\s*\|[-+]?\d*\s*(#.*)?$/.test(line);
}

/** 脚本键名：值里放的是 JS。 */
const SCRIPT_KEY_RE =
  /^\s*-?\s*"?\s*(script|脚本|on_start|on_end|on_revive|on_exhausted|trigger_script|进入脚本|离开脚本|开始脚本|通关脚本|超时脚本|start\.script)\s*"?\s*:/;

const CONDITION_KEY_RE = /^\s*-?\s*"?\s*(condition|条件|when|通关条件|complete_when)\s*"?\s*:/;

/** 收集「值会被当 JS 执行」的行区间。 */
function collectScriptRanges(fileName: string, lines: string[]): Region[] {
  const out: Region[] = [];

  if (fileName === 'scripts.yml') {
    // 整个文件都是钩子：以顶层键为界
    let current: Region | null = null;
    let currentHook: string | undefined;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*#/.test(line) || line.trim() === '') continue;
      const top = /^([A-Za-z_-][\w-]*)\s*:/.exec(line);
      if (top) {
        if (current) out.push(current);
        currentHook = top[1];
        current = { start: i, end: lines.length - 1, hook: currentHook, blockScalar: isBlockScalarKeyLine(line) };
        continue;
      }
      void CONDITION_KEY_RE;
    }
    if (current) out.push(current);
    // 把每个钩子的结束行收紧
    for (let i = 0; i < out.length; i++) {
      out[i].end = i + 1 < out.length ? out[i + 1].start - 1 : lines.length - 1;
    }
    return out;
  }

  // 其它文件：找到 脚本/条件 键，往下的缩进块就是 JS
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!SCRIPT_KEY_RE.test(line) && !CONDITION_KEY_RE.test(line)) continue;
    const indent = indentOf(line);
    let end = i;
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (l.trim() === '' || /^\s*#/.test(l)) {
        end = j;
        continue;
      }
      if (indentOf(l) <= indent) break;
      end = j;
    }
    out.push({ start: i, end, blockScalar: isBlockScalarKeyLine(line) });
    i = end;
  }
  return out;
}

function indentOf(line: string): number {
  const m = /^(\s*)/.exec(line);
  return m ? m[1].replace(/\t/g, '  ').length : 0;
}

// ==================================================================
//  脚本内容检查
// ==================================================================

function checkScriptRegion(
  input: DiagnosticsInput,
  region: Region,
  dir: string | undefined,
  lines: string[],
): Diagnostic[] {
  const out: Diagnostic[] = [];
  const opts = input.options;

  for (let i = region.start; i <= region.end && i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*#/.test(line)) continue;

    if (opts.unknownMethod) {
      out.push(...checkMethodCalls(line, i, dir, input.index));
    }

    // 未知文本占位符
    out.push(...checkPlaceholders(line, i));

    // 时间写法（3秒钟 / 5分钟 这类会静默变成 0）
    out.push(...checkTimeStrings(line, i));

    // 引号漏写（选择器 / 颜色代码 / 中文文本）—— 插件会直接抛语法错误
    out.push(...checkQuoteMistakes(line, i));

    // 块标量里的两种排版坑（YAML 的常识在这里全都不成立）
    if (region.blockScalar) {
      out.push(...checkBlockScalarLine(line, i));
    }

    // player 不可用
    if (region.hook && !hookHasTrigger(region.hook)) {
      const m = /\b(player|trigger)\b/.exec(line);
      if (m && !/typeof\s+(player|trigger)\s*!==/.test(line) && !/typeof\s+(player|trigger)\s*===/.test(line)) {
        out.push({
          range: Range.create(i, m.index, i, m.index + m[1].length),
          severity: SEVERITY_WARN,
          source: 'liudungeon',
          message:
            `${region.hook} 钩子里没有触发者，直接引用 ${m[1]} 会抛 ReferenceError（脚本被静默跳过）。` +
            `\n改成 if (typeof ${m[1]} !== 'undefined') { ... } 或直接用 action.message('@all', ...)。`,
        });
      }
    }
  }
  return out;
}

/**
 * `|-` 块里的排版坑：块内容是**原样 JavaScript**，YAML 的规则一条都不适用。
 *
 *   1. 整行被引号包住（`"action.xxx()"`）→ 一个字符串字面量：不报错，但什么都不做
 *      —— 这是从"列表写法"改成块写法时最容易留下的一层引号；
 *   2. 行尾的 `#` 注释 → 在 JS 里 `#` 是私有字段语法，整段脚本语法错误、
 *      被引擎静默跳过（控制台只有一行 `Expected an operand but found error`）
 *      —— 想写注释要用 `//`。
 */
function checkBlockScalarLine(line: string, lineNo: number): Diagnostic[] {
  const out: Diagnostic[] = [];
  const body = line.trim();
  if (body === '' || body.startsWith('//')) return out;

  const wholeQuoted = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\s*;?$/.test(body);
  if (wholeQuoted) {
    out.push({
      range: Range.create(lineNo, line.length - line.trimStart().length, lineNo, line.length),
      severity: SEVERITY_WARN,
      source: 'liudungeon',
      message:
        '这一行整行被引号包住，它只是一个字符串字面量：脚本不报错，但什么都不会执行。' +
        '\n`|-` 块里不需要外层引号（那是列表写法的遗留），去掉首尾引号即可。',
      code: 'block-quoted-line',
    });
  }

  const hash = bareHashIndex(line);
  if (hash >= 0) {
    out.push({
      range: Range.create(lineNo, hash, lineNo, hash + 1),
      severity: SEVERITY_ERROR,
      source: 'liudungeon',
      message:
        '`|-` 块里是纯 JavaScript，`#` 不是注释（`#` 在 JS 里是私有字段语法），' +
        '整段脚本会直接语法错误、被引擎静默跳过。注释请写成 `//`。',
      code: 'block-hash-comment',
    });
  }
  return out;
}

/** 行内引号外的第一个 `#` 的位置；没有返回 -1。 */
function bareHashIndex(line: string): number {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '\\') {
      i++;
      continue;
    }
    if (c === "'" && !inDouble) inSingle = !inSingle;
    else if (c === '"' && !inSingle) inDouble = !inDouble;
    else if (c === '#' && !inSingle && !inDouble) return i;
  }
  return -1;
}

function hookHasTrigger(hook: string): boolean {
  const norm = hook.replace(/-/g, '_');
  const info = HOOK_NAMES.get(norm) ?? HOOK_NAMES.get(hook);
  return info ? info.hasTrigger : false;
}

function checkMethodCalls(
  line: string,
  lineNo: number,
  dir: string | undefined,
  index: IndexStore,
): Diagnostic[] {
  const out: Diagnostic[] = [];
  const re = /\b(action|dungeon)\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    const object = m[1];
    const methodName = m[2];
    const table = object === 'action' ? ACTION_METHODS : DUNGEON_METHODS;
    const method = table.get(methodName);
    const nameStart = m.index + m[0].indexOf(methodName);

    if (!method) {
      out.push({
        range: Range.create(lineNo, nameStart, lineNo, nameStart + methodName.length),
        severity: SEVERITY_WARN,
        source: 'liudungeon',
        message: `${object}.${methodName}() 不存在（脚本引擎按 TypeError 静默吞掉，这一行不会生效）。`,
        code: 'unknown-method',
      });
      continue;
    }

    // 参数个数：与数据里同名重载的有效参数个数集合比对。
    // 以前只报「给多了」，少写一个参数（如 title 少传副标题）就静默无效，
    // 服主只能等服务端运行时报 Arity error 才发现 —— 现在没有重载能接住的写法直接标出来。
    const call = extractCall(line, m.index + m[0].length - 1);
    if (call) {
      const arity = countArgs(call.args);
      const rows = overloadRows(methodName, object);
      if (rows.length > 0 && !matchesSomeOverload(rows, arity)) {
        const arities = [...new Set(rows.map((r) => r.params.length))].sort((a, b) => a - b).join(' 或 ');
        const sigs = rows.map((r) => r.signature).join(' / ');
        out.push({
          range: Range.create(lineNo, nameStart, lineNo, nameStart + methodName.length),
          severity: SEVERITY_WARN,
          source: 'liudungeon',
          message: `${object}.${methodName} 没有 ${arity} 个参数的版本（可用 ${arities} 个参数）。签名：${sigs}`,
          code: 'arity',
        });
      }

      // 选择器检查：第一个参数是 '@xxx' 形式
      const first = call.args[0]?.trim() ?? '';
      if (first && SELECTOR_LIKE.test(first)) {
        const value = first.slice(1, -1);
        const at = line.indexOf(first, nameStart);
        if (value.startsWith('@') && dir !== undefined && !SELECTORS.has(value)) {
          out.push({
            range: Range.create(lineNo, Math.max(0, at), lineNo, Math.max(0, at) + first.length),
            severity: SEVERITY_WARN,
            source: 'liudungeon',
            message:
              `选择器 ${value} 没有实现：resolveSelector 里没有这个分支，会按玩家名解析并回落到触发者。` +
              `可用：@all / @trigger / @others / @nearest / @random（以及中文别名）。`,
            code: 'selector',
          });
        }
      }

      // 名字类参数检查（组名 / 区域名 / 奖励名 / 点位）
      if (dir) {
        // 重载要按实参个数挑那一行再校验：trigger_interact 既有 (selector, id)
        // 也有 (id)，拿两参那行去查单参调用会去读 args[1]（undefined）然后直接放行 ——
        // 表现就是「单参写法里名字写错了不报」。多参重载同理。
        const row = rows.find((r) => r.params.length === arity) ?? method;
        out.push(...checkNamedArgs(row, methodName, call, lineNo, index, dir));
      }
    }
  }
  return out;
}

/** 同名重载的全部数据行（数据里重载会被拆成多行）。 */
function overloadRows(methodName: string, object: string): ApiMethod[] {
  const table = object === 'action' ? ACTION_OVERLOADS : DUNGEON_OVERLOADS;
  return table.get(methodName) ?? [];
}

/**
 * 参数个数是否被某个重载接住。
 * 末位参数是 {@code ...xxx} 的可变参数按「至少给够前面的」放宽，避免随机组名误报。
 */
function matchesSomeOverload(rows: ApiMethod[], arity: number): boolean {
  return rows.some((m) => {
    const last = m.params[m.params.length - 1];
    if (last?.name.startsWith('...')) return arity >= m.params.length - 1;
    return arity === m.params.length;
  });
}

const NAMED_ARG_KINDS: Record<string, RefKind> = {
  spawn_group: 'groups',
  monster_group: 'groups',
  random_spawn_group: 'groups',
  random_monster_group: 'groups',
  stop_repeat: 'groups',
  cancel_group: 'groups',
  clear_group: 'groups',
  skip_group: 'groups',
  wait_clear: 'groups',
  getAliveMonsterCount: 'groups',
  isGroupCleared: 'groups',
  isGroupActive: 'groups',
  getGroupSpawned: 'groups',
  getGroupKilled: 'groups',
  isBossKilled: 'groups',
  enable_zone: 'zones',
  disable_zone: 'zones',
  teleport_zone: 'zones',
  getZonePlayerCount: 'zones',
  isZoneEnabled: 'zones',
  trigger_interact: 'interacts',
  grant_reward: 'rewards',
  reward: 'rewards',
  goto_stage: 'stages',
  teleport_point: 'points',
};

function checkNamedArgs(
  method: ApiMethod,
  methodName: string,
  call: { args: string[]; argStarts: number[] },
  lineNo: number,
  index: IndexStore,
  dir: string,
): Diagnostic[] {
  // 显式表优先；没列到的按 references.ts 的 RULES 兜底（那份是方法名 → 引用类型的唯一出处）。
  const kind = NAMED_ARG_KINDS[methodName] ?? kindOfJsMethod(methodName);
  if (!kind) return [];
  const idx = method.params.findIndex((p) => !/selector/i.test(p.name));
  const pos = idx >= 0 ? idx : 0;
  const raw = call.args[pos]?.trim();
  if (!raw || !/^['"]/.test(raw)) return [];
  const value = raw.slice(1, -1);
  if (!value || value.includes('{') || value.startsWith('@')) return [];
  if (index.has(kind, dir, value)) return [];
  const start = call.argStarts[pos] ?? 0;
  return [
    {
      range: Range.create(lineNo, start, lineNo, start + raw.length),
      severity: SEVERITY_WARN,
      source: 'liudungeon',
      message: `${REF_LABEL[kind]}「${value}」在本副本里没有定义（检查拼写；定义位置见 ${definingFile(kind)}）。`,
      code: 'unknown-reference',
    },
  ];
}

// 每种引用定义在哪个文件 —— 用于「引用了不存在的 X」的诊断文案。
// 用查表而不是 switch + default：default 会把新增的类型（tasks、obstacles）
// 悄悄说成 zones.yml，报错指错文件比不报还费时间。
const DEFINING_FILE_TEXT: Record<RefKind, string> = {
  groups: 'monsters.yml',
  zones: 'zones.yml',
  obstacles: 'obstacles.yml',
  interacts: 'interacts.yml',
  rewards: 'rewards.yml',
  stages: 'stages.yml',
  tasks: 'tasks.yml',
  points: 'zones.yml 的 点位',
};

function definingFile(kind: RefKind): string {
  return DEFINING_FILE_TEXT[kind];
}

/** 从 `(` 位置开始做简单的括号配对，切出参数。 */
function extractCall(line: string, openParen: number): { args: string[]; argStarts: number[] } | null {
  let depth = 0;
  let inS = false;
  let inD = false;
  const args: string[] = [];
  const argStarts: number[] = [];
  let current = '';
  let currentStart = openParen + 1;
  for (let i = openParen; i < line.length; i++) {
    const ch = line[i];
    if (inS) {
      current += ch;
      if (ch === "'" && line[i - 1] !== '\\') inS = false;
      continue;
    }
    if (inD) {
      current += ch;
      if (ch === '"' && line[i - 1] !== '\\') inD = false;
      continue;
    }
    if (ch === "'") {
      inS = true;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inD = true;
      current += ch;
      continue;
    }
    if (ch === '(') {
      depth++;
      if (depth > 1) current += ch;
      continue;
    }
    if (ch === ')') {
      depth--;
      if (depth === 0) {
        if (current.trim() !== '' || args.length > 0) {
          args.push(current.trim());
          argStarts.push(currentStart);
        }
        return { args, argStarts };
      }
      current += ch;
      continue;
    }
    if (ch === ',' && depth === 1) {
      args.push(current.trim());
      argStarts.push(currentStart);
      current = '';
      currentStart = i + 1;
      continue;
    }
    current += ch;
  }
  return null;
}

function countArgs(args: string[]): number {
  return args.filter((a) => a !== '').length;
}

/**
 * 区域脚本额外注入的占位符（ZoneManager.runZoneScript 在执行前对每一行做替换）。
 * 不在全局占位符名单里，但必须认，否则 zones.yml 的进入/离开脚本会被误报。
 */
const ZONE_PLACEHOLDERS = new Set([
  '{zone}',
  '{区域}',
  '{zone.name}',
  '{区域名称}',
  '{from_zone}',
  '{来源区域}',
]);

/**
 * 文本占位符检查：只在会做替换的那几个动作上做。
 *
 * <p>{@code hologram} 也要算进来 —— 插件的 {@code ActionApi.applyPlaceholders} 现在同样
 * 作用在它的**文本与位置参数**上（写 {@code '{player.x},{player.y},{player.z}'} 就是
 * "在玩家死亡地点挂字"），漏了它的话：写错占位符不提示，写对了反而可能被别的检查骚扰。
 */
function checkPlaceholders(line: string, lineNo: number): Diagnostic[] {
  if (!/\baction\s*\.\s*(message|title|actionbar|broadcast|hologram)\s*\(/.test(line)) return [];
  const out: Diagnostic[] = [];
  const re = /\{([A-Za-z_][\w.]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    const key = m[1];
    if (key.startsWith('random') || key.startsWith('var')) continue;
    if (SELECTORS.has(m[0])) continue;
    if (ZONE_PLACEHOLDERS.has(m[0])) continue;
    if (!PLACEHOLDERS.has(m[0])) {
      out.push({
        range: Range.create(lineNo, m.index, lineNo, m.index + m[0].length),
        severity: SEVERITY_INFO,
        source: 'liudungeon',
        message: `占位符 ${m[0]} 不会被替换，会原样显示给玩家。可用：{player.name} {player.level} {player.health} {player.x} {player.y} {player.z} {player.pos} {dungeon.time} {dungeon.players} {dungeon.name} {total_kills} {var:名字} {random:1-100}`,
        code: 'placeholder',
      });
    }
  }
  return out;
}

/**
 * 引号漏写：选择器 / 颜色代码 / 中文文本。
 *
 * <p>与插件侧 `ScriptHints.java` 是同一套判定（两边各有自检）。插件加载时会直接抛
 * `SyntaxError: Expected an operand but found error`，**整个脚本块都不执行**，
 * 而报错信息完全看不出"少的是引号"；文档里的选择器表又都是不带引号的写法，照抄就中招。
 * 所以在编辑器里先把这三类标出来，并给一次点击就能套上引号的修复。
 */
function checkQuoteMistakes(line: string, lineNo: number): Diagnostic[] {
  const out: Diagnostic[] = [];
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if ((inSingle || inDouble) && c === '\\') {
      escaped = true;
      continue;
    }
    if (!inDouble && c === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && c === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) continue;

    // 注释不算代码（YAML 行尾注释里常出现 @all 这种词）
    if (c === '/' && (line[i + 1] === '/' || line[i + 1] === '*')) return out;
    if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return out;

    let what: string | null = null;
    let severity: DiagnosticSeverity = SEVERITY_ERROR;
    if (c === '@' && isNameChar(line[i + 1])) {
      what = '选择器';
    } else if (c === '&' && isColorCode(line[i + 1])) {
      what = '颜色代码';
    } else if (isCjk(c) && i > 0 && isArgStart(line, i) && isWholeArg(line, i)) {
      // 只在"它自己就是整个参数"时才算：if (玩家数 >= 1) 这种正常表达式不误报
      what = '文本';
      severity = SEVERITY_WARN;
    }
    if (!what) continue;

    const end = argEnd(line, i);
    const arg = line.slice(i, end).replace(/\s+$/, '');
    out.push({
      range: Range.create(lineNo, i, lineNo, i + arg.length),
      severity,
      source: 'liudungeon',
      message:
        `参数 \`${arg}\` 少了引号 —— ${what}必须写成字符串：'${arg}'。` +
        `\n插件加载时会报语法错误（Expected an operand but found error），整个脚本块都不会执行。`,
      code: 'script-quote',
    });
    i = end - 1;
  }
  return out;
}

/** 从 start 起的"参数"到哪里结束：括号深度 0 处的 , 或 ) 为止。 */
function argEnd(line: string, start: number): number {
  let depth = 0;
  for (let i = start; i < line.length; i++) {
    const c = line[i];
    if (c === "'" || c === '"') {
      const q = c;
      i++;
      while (i < line.length && line[i] !== q) {
        if (line[i] === '\\') i++;
        i++;
      }
      continue;
    }
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') {
      if (depth === 0) return i;
      depth--;
    } else if (c === ',' && depth === 0) {
      return i;
    }
  }
  return line.length;
}

function isArgStart(line: string, i: number): boolean {
  for (let k = i - 1; k >= 0; k--) {
    const c = line[k];
    if (c === ' ' || c === '\t') continue;
    return c === '(' || c === ',';
  }
  return false;
}

function isWholeArg(line: string, i: number): boolean {
  let wordEnd = i;
  while (wordEnd < line.length && isCjk(line[wordEnd])) wordEnd++;
  if (wordEnd === i) return false;
  return line.slice(wordEnd, argEnd(line, i)).trim() === '';
}

function isNameChar(c: string | undefined): boolean {
  return c !== undefined && /[A-Za-z0-9_\u4e00-\u9fff]/.test(c);
}

function isCjk(c: string): boolean {
  return c >= '\u4e00' && c <= '\u9fff';
}

function isColorCode(c: string | undefined): boolean {
  return c !== undefined && '0123456789abcdefklmnorABCDEFKLMNOR'.includes(c);
}

/** 时间字符串：单位必须紧跟数字，且只用 s/秒 m/分/min h/时 t/tick ms/毫秒/纯数字。 */
const BAD_TIME = /(['"])(\d+)\s*(秒钟|分钟|小时|seconds?|minutes?|hours?|ticks?)\1/g;
function checkTimeStrings(line: string, lineNo: number): Diagnostic[] {
  const out: Diagnostic[] = [];
  const re = new RegExp(BAD_TIME.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    const at = m.index + 1;
    out.push({
      range: Range.create(lineNo, at, lineNo, at + (m[2] + m[3]).length),
      severity: SEVERITY_WARN,
      source: 'liudungeon',
      message: `时间写法 "${m[2]}${m[3]}" 解析失败会静默变成 0。只能写 ${m[2]}s / ${m[2]}秒${m[3] === '分钟' ? `（或 ${m[2]}m / ${m[2]}分）` : ''}。`,
      code: 'time-format',
    });
  }
  return out;
}

// ==================================================================
//  跨文件引用
// ==================================================================

function checkReferences(
  input: DiagnosticsInput,
  dir: string,
  lines: string[],
  self: ReturnType<IndexStore['forFile']>,
): Diagnostic[] {
  const out: Diagnostic[] = [];
  const name = baseName(input.filePath);

  // YAML 侧的跨文件引用：`zone: 大厅`、`交互: 能量核心`、`下一阶段: Boss战` 这类。
  // 键名表在 references.ts 的 RULES.yamlRefKeys（与脚本参数、补全共用一份）。
  // 判定条件刻意收紧，宁可漏报也不误报：值必须是单个标量（带引号或裸写），
  // 且不像坐标/数字/开关 —— 否则 `默认开启: true`、`范围: '0,64,0 ~ 1,65,1'`
  // 都会被拿去查名字，报出一堆「区域「true」不存在」。
  for (let i = 0; i < lines.length; i++) {
    // 列表项里的键（`- reward: 通关奖励`）也要查：宝箱选项、怪物条目都是这种写法，
    // 不加这个可选的 `- ` 前缀，那一整类引用就完全没人管。
    const m = /^\s*(?:-\s+)?([^\s:#-][^:#]*?)\s*:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const kind = refKindOfYamlKey(m[1].trim());
    if (!kind) continue;

    const raw = m[2].trim();
    if (!raw || raw.startsWith('#') || raw.startsWith('|') || raw.startsWith('[') || raw.startsWith('{')) continue;

    // 带引号 → 整个引号内容就是名字（允许中间有空格，如 'Boss 门'）
    const quoted = /^(['"])(.*)\1\s*(?:#.*)?$/.exec(raw);
    let value: string | null = null;
    if (quoted) {
      value = quoted[2];
    } else {
      const bare = /^([^\s#'"]+)\s*(?:#.*)?$/.exec(raw);
      if (bare) value = bare[1];
    }
    if (value === null || value === '') continue;
    // 坐标 / 数字 / 开关：不是名字
    if (/^-?\d/.test(value)) continue;
    if (/^(true|false|yes|no|on|off|null|~)$/i.test(value)) continue;
    if (value.includes('~') || value.includes(',')) continue;

    if (input.index.has(kind, dir, value)) continue;
    const at = lines[i].indexOf(raw);
    out.push({
      range: Range.create(i, at, i, at + raw.length),
      severity: SEVERITY_WARN,
      source: 'liudungeon',
      message:
        `${REF_LABEL[kind]}「${value}」在本副本里没有定义` +
        `（检查拼写；定义位置见 ${definingFile(kind)}）。`,
      code: 'unknown-reference',
    });
  }

  // trigger_group 指向同文件里的组名，文案带「已有」清单，单独给一条更具体的
  if (name === 'monsters.yml' && self) {
    const groups = new Set(self.defs.groups.map((g) => g.name));
    for (let i = 0; i < lines.length; i++) {
      const m = /^\s*(trigger_group|group|触发组)\s*:\s*['"]?([^'"#\s]+)['"]?/.exec(lines[i]);
      if (!m) continue;
      const target = m[2];
      if (groups.has(target)) continue;
      // 上面那条通用检查已经报过同一行就不重复（避免同一处两个红点）
      if (out.some((d) => d.range.start.line === i)) continue;
      const at = lines[i].indexOf(target);
      out.push({
        range: Range.create(i, at, i, at + target.length),
        severity: SEVERITY_WARN,
        source: 'liudungeon',
        message: `trigger_group 指向的怪物组「${target}」不存在${groups.size ? `。已有：${[...groups].join(' / ')}` : ''}`,
        code: 'unknown-reference',
      });
    }
  }

  // zones.yml 的 范围 / 点位 只在语法明显错时提示
  if (name === 'zones.yml') {
    for (let i = 0; i < lines.length; i++) {
      const m = /^\s*(范围|region|bounds)\s*:\s*['"]?([^'"#]+)['"]?/.exec(lines[i]);
      if (!m) continue;
      const value = m[2].trim();
      if (!/^\s*-?\d+(\s*,\s*-?\d+){2}\s*~\s*-?\d+(\s*,\s*-?\d+){2}\s*$/.test(value)) {
        const at = lines[i].indexOf(m[2]);
        out.push({
          range: Range.create(i, at, i, at + m[2].length),
          severity: SEVERITY_INFO,
          source: 'liudungeon',
          message: '范围推荐写成 "x1,y1,z1 ~ x2,y2,z2"（两个对角坐标，用 ~ 隔开）。',
          code: 'zone-range',
        });
      }
    }
  }

  // 奖励名（rewards.yml 的顶层键）与 action.grant_reward 的交叉检查已在脚本区做
  void dir;
  return out;
}

// ==================================================================
//  条件里的中文词（插件不认识就恒为 false）
// ==================================================================

/** 全角比较符/等号：插件的中文替换只认 ASCII 运算符，全角写法会直接语法错误。 */
const FULLWIDTH_OPS: Record<string, string> = {
  '≤': '<=',
  '≥': '>=',
  '＝': '==',
  '＜': '<',
  '＞': '>',
  '＋': '+',
  '－': '-',
};

/** 条件里的中文词按「长的在前」匹配，与 ScriptEngine.CN_KEYWORDS 的替换顺序一致。 */
const CN_KEYWORDS_BY_LENGTH: string[] = [...CONDITION_KEYWORDS.map((k) => k.cn)].sort(
  (a, b) => b.length - a.length,
);

/**
 * 条件值里「插件不认识的中文词」与「全角运算符」。
 *
 * <p><b>为什么必须在编辑器里报</b>：这类写法在服务端是**完全静默**的 ——
 * `怪物小于等于 5` 里的「小于等于」在 JS 里是合法标识符，语法校验查不出来，
 * 运行期变成 `ReferenceError` → 被"按 false 处理"的策略吞掉 →
 * 表现是「这波怪永远不出来，日志里只有一行『启动条件未满足』」。
 * 插件 1.6.0 起 `/ld doctor`、加载期与运行期都会点名，编辑器这边提前报同样的词。
 *
 * <p>字符串字面量里的中文**不算**：`dungeon.getAliveMonsterCount('第一波') <= 0`
 * 里的组名本来就是中文，那是完全合法的写法。
 */
function checkConditionChinese(fileName: string, lines: string[]): Diagnostic[] {
  const out: Diagnostic[] = [];
  const paths = linePaths(lines);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!CONDITION_KEY_RE.test(line)) continue;
    if (/^\s*#/.test(line)) continue;
    if (fileName === 'scripts.yml' && (paths[i]?.parent ?? '') === '') {
      // scripts.yml 顶层没有 condition 键（只有 start.condition 这种子键）
      continue;
    }

    const indent = indentOf(line);
    const segments: { text: string; line: number; at: number }[] = [];

    // 1) 写在键这一行右边：`condition: 存活怪物 <= 5`
    const inline = line.slice(line.indexOf(':') + 1);
    if (inline.trim() !== '' && !isBlockScalarKeyLine(line)) {
      segments.push({ text: inline, line: i, at: line.indexOf(':') + 1 });
    }

    // 2) 键下面那条 `- ...` 列表 / `|-` 块（一直读到缩进回到同级或更浅）
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (l.trim() === '') continue;
      if (indentOf(l) <= indent) break;
      if (/^\s*#/.test(l)) continue;
      const item = /^\s*-\s+(.*)$/.exec(l);
      const body = item ? item[1] : l.trim();
      const at = item ? l.indexOf(item[1]) : indentOf(l);
      segments.push({ text: body, line: j, at: Math.max(at, 0) });
    }

    for (const seg of segments) {
      out.push(...conditionSegmentDiagnostics(seg.text, seg.line, seg.at));
    }
  }
  return out;
}

/** 检查一段条件文本（一行），返回它的诊断。 */
function conditionSegmentDiagnostics(text: string, lineNo: number, baseAt: number): Diagnostic[] {
  const out: Diagnostic[] = [];

  // 字符串字面量整段挖掉（组名就是中文，不能算未识别词）；等长换成空格，位置对得上
  const bare = stripQuoted(text);
  const at = (idx: number) => baseAt + idx;

  // 1) 全角运算符：插件只认 >= / <= / == 这类 ASCII 写法
  for (let i = 0; i < bare.length; i++) {
    const ascii = FULLWIDTH_OPS[bare[i]];
    if (!ascii) continue;
    const col = at(i);
    out.push({
      range: Range.create(lineNo, col, lineNo, col + 1),
      severity: SEVERITY_ERROR,
      source: 'liudungeon',
      message:
        `全角符号 \`${bare[i]}\` 不是运算符：中文条件只认 ASCII 的 ${ascii} 这一族写法。` +
        `\n整条条件会变成语法错误被当成 false（怪物永远不出来），改成 \`${ascii}\` 即可。`,
      code: 'condition-fullwidth',
    });
  }

  // 2) 翻译表以外的中文词
  let rest = bare;
  for (const kw of CN_KEYWORDS_BY_LENGTH) rest = rest.split(kw).join(' ');
  const unknown: { word: string; at: number }[] = [];
  const re = /[\u3400-\u4dbf\u4e00-\u9fff]+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(rest)) !== null) {
    const word = m[0];
    if (unknown.some((u) => u.word === word)) continue;
    unknown.push({ word, at: at(m.index) });
  }
  if (unknown.length) {
    const list = unknown.map((u) => `「${u.word}」`).join('、');
    const first = unknown[0];
    out.push({
      range: Range.create(lineNo, first.at, lineNo, first.at + first.word.length),
      severity: SEVERITY_WARN,
      source: 'liudungeon',
      message:
        `条件里有插件不认识的中文词 ${list}：它们会被当成未定义标识符 → 条件恒为 false，` +
        `怪物永远不出来，而日志里只说「启动条件未满足」。` +
        `\n可用的中文词：${CONDITION_KEYWORDS.map((k) => k.cn).join(' / ')}` +
        `\n其余请写 JS（例如 dungeon.getAliveMonsterCount('wave_1') <= 0）或 /ld doctor 复查。`,
      code: 'condition-unknown-chinese',
    });
  }

  return out;
}

/**
 * 把单引号/双引号/反引号包起来的片段换成等长空格。
 *
 * <p>换空格而不是直接删：诊断区间要落在原文的那一列上。
 */
function stripQuoted(text: string): string {
  const chars = text.split('');
  let quote: string | null = null;
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (quote) {
      if (c === '\\') {
        chars[i] = ' ';
        i++;
        if (i < chars.length) chars[i] = ' ';
        continue;
      }
      if (c === quote) quote = null;
      chars[i] = ' ';
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c;
      chars[i] = ' ';
    }
  }
  return chars.join('');
}

// ==================================================================
//  钩子名与 dungeon.spawn
// ==================================================================

/**
 * 插件读不到的键。
 *
 * <p>插件的解析器一律是「按名字取键、取不到就用默认值」（`Keys.getString`），
 * 所以键名写错既不报错也不生效 —— 服主的表现是「照文档配了，进本什么都没有」。
 * 实测就有：障碍物里写 `开启时候:`（插件只认 `开启时` / `on_delete` / `删除时`），
 * 那行声音脚本一次都不会执行，日志里也没有任何痕迹。
 *
 * <p><b>只在数据能完整枚举子键的层级上核对</b>：某一层的键名是动态的（怪物组名、
 * 障碍物名、`<规则名>`、`<秒数>` 这类占位节点）时整层跳过 —— 那里本来就什么都能写。
 * 这条规则同时也挡住了绝大多数误报：数据里没有的层级一律不管。
 */
function checkUnknownKeys(
  fileName: string,
  lines: string[],
  scriptRanges: Region[],
): Diagnostic[] {
  const out: Diagnostic[] = [];
  const cfg = CONFIG_FILE_BY_NAME.get(fileName);
  if (!cfg) return out;
  const inScript = (line: number) => scriptRanges.some((r) => line >= r.start && line <= r.end);
  // 一次扫描拿到每行的父路径（逐行调 analyze 是 O(行数²)，56KB 的 monsters.yml 会卡住诊断）
  const paths = linePaths(lines);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '' || /^\s*#/.test(line)) continue;
    if (inScript(i)) continue;
    const m = /^(\s*)(?:-\s+)?(?:"([^"]+)"|'([^']+)'|([^:#]+?))\s*:(?:\s|$)/.exec(line);
    if (!m) continue;
    const key = (m[2] ?? m[3] ?? m[4] ?? '').trim();
    if (!key) continue;

    const { keys, dynamic } = dataChildren(fileName, paths[i]?.parent ?? '');
    if (dynamic || keys.length === 0) continue; // 这一层是动态命名 / 数据里没有 → 不管
    if (keys.some((n) => keySpellings(n).includes(key))) continue;

    const near = closestSpelling(key, keys.flatMap((n) => keySpellings(n)));
    const at = line.indexOf(key);
    out.push({
      range: Range.create(i, at, i, at + key.length),
      severity: SEVERITY_WARN,
      source: 'liudungeon',
      message:
        `插件不读「${key}」这个键（${schemaLabel(fileName)} 这一层只有 ` +
        `${keys.map((n) => n.key).join(' / ')}）：键名对不上时解析器取默认值，` +
        `既不报错也不生效。` + (near ? `是不是想写「${near}」？` : ''),
      code: 'unknown-key',
    });
  }
  return out;
}

/**
 * 容器与根级条目混写：**有容器时，写在根上的条目一律不生效**。
 *
 * <p>插件解析器只有一句话：先找容器节，**取到了就再不看根**（{@code DungeonRegistry.parse*}
 * 里的 {@code raw = getKeys(yml, "区域", "zones"); if (raw.isEmpty()) raw = getKeys(yml);}）。
 * 所以「文件里既有 `区域:` 又有一批写在根上的区域」时，根上那批是**静默失效**的：
 * 不报错、不警告，脚本按名字引用它们时才在控制台留一行"引用的区域不存在"。
 *
 * <p>只对「节」报警（下一行有更深缩进的键），标量键不管 —— 那种多半是引用或注释性配置，
 * 不是"写错地方的条目"。
 */
function checkContainerMixedWithRoot(
  fileName: string,
  lines: string[],
  scriptRanges: Region[],
): Diagnostic[] {
  const optional = optionalContainerSegment(fileName);
  if (!optional) return [];
  const out: Diagnostic[] = [];
  const inScript = (line: number) => scriptRanges.some((r) => line >= r.start && line <= r.end);
  const paths = linePaths(lines);
  const canon = canonicalSpellings(fileName);

  // 容器那一行（根级、且归一化后就是容器名）
  let containerLine = -1;
  let containerText = optional;
  for (let i = 0; i < lines.length; i++) {
    const hit = topLevelSection(lines, paths, i, inScript);
    if (!hit) continue;
    if ((canon?.get(hit.key) ?? hit.key) === optional) {
      containerLine = i;
      containerText = hit.key;
      break;
    }
  }
  if (containerLine < 0) return out;

  // 容器里**至少得有一个"节"子键**，插件才不会回退到根：解析器收的是节（getSectionMap
  // 只把节型子键算进 raw），一个只有标量的 `区域:` 等于空的，根上那些照样会被读。
  const hasSectionChild = lines.some((_, j) =>
    (paths[j]?.parent ?? '') === containerText && hasDeeperChild(lines, j));
  if (!hasSectionChild) return out;

  for (let i = 0; i < lines.length; i++) {
    const hit = topLevelSection(lines, paths, i, inScript);
    if (!hit || i === containerLine) continue;
    if ((canon?.get(hit.key) ?? hit.key) === optional) continue;
    const at = lines[i].indexOf(hit.key);
    out.push({
      range: Range.create(i, at, i, at + hit.key.length),
      severity: SEVERITY_WARN,
      source: 'liudungeon',
      message:
        `文件里已经有「${containerText}」这一层了：插件这时只读容器里，` +
        `写在根节点的「${hit.key}」不会被读到。要么把它挪进「${containerText}」，` +
        `要么把「${containerText}」这层删掉（两种写法只能留一种）。`,
      code: 'container-mixed',
    });
  }
  return out;
}

/** 这一行是不是「根级、且是节（下面有缩进更深的内容）」的键；不是返回 null。 */
function topLevelSection(
  lines: string[],
  paths: { parent: string }[],
  i: number,
  inScript: (line: number) => boolean,
): { key: string } | null {
  const line = lines[i];
  if (line.trim() === '' || /^\s*#/.test(line)) return null;
  if ((paths[i]?.parent ?? '') !== '') return null;
  if (inScript(i)) return null;
  const m = /^(\s*)(?:-\s+)?(?:"([^"]+)"|'([^']+)'|([^:#]+?))\s*:(?:\s|$)/.exec(line);
  if (!m) return null;
  const key = (m[2] ?? m[3] ?? m[4] ?? '').trim();
  if (!key) return null;
  return hasDeeperChild(lines, i) ? { key } : null;
}

/** 该行下面有没有缩进更深的非空行（用来区分「节」与「标量键」）。 */
function hasDeeperChild(lines: string[], i: number): boolean {
  const indent = indentOf(lines[i]);
  for (let j = i + 1; j < lines.length; j++) {
    const l = lines[j];
    if (l.trim() === '' || /^\s*#/.test(l)) continue;
    return indentOf(l) > indent;
  }
  return false;
}

/**
 * 数据里某一层的子键；`dynamic` = 这一层有占位节点（名字随便写）。
 *
 * <p>结果按「文件 + 父路径」缓存：一个文件里绝大多数行的父路径是重复的
 * （2592 行的 monsters.yml 只有几十种），不缓存的话每行都要把全部节点过一遍，
 * 实测这一项就占掉诊断 70ms 里的绝大部分。
 */
const CHILD_CACHE = new Map<string, { keys: ConfigNode[]; dynamic: boolean }>();

function dataChildren(
  file: string,
  parentPath: string,
): { keys: ConfigNode[]; dynamic: boolean } {
  const cacheKey = `${file}\u0000${parentPath}`;
  const cached = CHILD_CACHE.get(cacheKey);
  if (cached) return cached;

  const cfg = CONFIG_FILE_BY_NAME.get(file);
  const keys: ConfigNode[] = [];
  // 容器可省略的文件（zones / stages / obstacles / interacts / tasks / chest_rewards）：
  // 根下写的就是条目 ID，名字由服主起 —— 是"动态命名"那一层。
  // 不这样判的话，`zones.yml` 里直接写 `spawn:`（游戏内编辑器保存的就是这种，插件也照读）
  // 会被报成「插件不读 spawn 这个键」，而它其实是这个副本的一个区域名。
  let dynamic = parentPath.trim() === '' && optionalContainerSegment(file) !== null;
  for (const n of cfg?.nodes ?? []) {
    const segments = splitPath(n.path);
    if (segments.length === 0) continue;
    if (!nodePathMatches(file, segments.slice(0, -1).join('.'), parentPath)) continue;
    if (n.key.includes('<')) {
      dynamic = true;
      continue;
    }
    keys.push(n);
  }
  const out = { keys, dynamic };
  CHILD_CACHE.set(cacheKey, out);
  return out;
}

/** 找一个最接近的写法（前缀相同或编辑距离 ≤ 2），用于提示。 */
function closestSpelling(input: string, candidates: string[]): string | null {
  let best: string | null = null;
  let bestScore = Infinity;
  for (const c of candidates) {
    if (c === input) continue;
    const d = editDistance(input, c);
    if (d < bestScore) {
      bestScore = d;
      best = c;
    }
  }
  return bestScore <= Math.max(2, Math.floor(input.length / 3)) ? best : null;
}

function editDistance(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
  }
  return dp[a.length][b.length];
}

function checkHooks(lines: string[]): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '' || /^\s*#/.test(line)) continue;
    // 顶层键名：必须是【非 ASCII 限制】的写法 —— 早先这条正则要求键以 [A-Za-z_] 开头，
    // 于是「开始: |-」这类中文钩子名直接不匹配、被 continue 掉：插件根本不认这个键
    // （钩子名只有 init/start/complete/fail/exit/player_death/all_death），
    // 脚本永远不会执行，而编辑器一句提示都不给。
    // 首字符排除 - 与空白，避免把列表项（`- id: Zombie`）和缩进内容当成钩子。
    const m = /^([^\s:#-][^:#]*?)\s*:/.exec(line);
    if (!m) continue;
    const hook = m[1];
    if (!HOOK_NAMES.has(hook)) {
      out.push({
        range: Range.create(i, 0, i, hook.length),
        severity: SEVERITY_WARN,
        source: 'liudungeon',
        message:
          `scripts.yml 里没有「${hook}」这个钩子，写了不会执行。` +
          `可用：${CONFIG_DATA.scriptHooks.map((h) => h.name).join(' / ')}`,
        code: 'unknown-hook',
      });
      continue;
    }
    const dead = DEAD_HOOKS.get(hook.replace(/-/g, '_'));
    if (dead) {
      out.push({
        range: Range.create(i, 0, i, hook.length),
        severity: SEVERITY_INFO,
        source: 'liudungeon',
        message: dead,
        code: 'dead-hook',
      });
    }
  }
  return out;
}

function checkSpawnKey(fileName: string, text: string): Diagnostic[] {
  if (fileName !== 'config.yml') return [];
  let doc;
  try {
    doc = parseDocument(text, { keepSourceTokens: false });
  } catch {
    return [];
  }
  const root = doc.contents;
  if (!(root instanceof YAMLMap)) return [];
  const dungeon = entryValue(root, ['dungeon', '地牢']);
  if (!(dungeon instanceof YAMLMap)) return [];
  const spawnKey = dungeon.items.find(
    (it) => scalarText(it.key) === 'spawn',
  );
  if (!spawnKey) return [];
  const offset = lineOffset(spawnKey.key);
  const line = offsetToLine(text, offset);
  const column = offset - lineStartOffset(text, offset);
  return [
    {
      range: Range.create(line, column, line, column + 'spawn'.length),
      severity: SEVERITY_ERROR,
      source: 'liudungeon',
      message:
        'spawn 写在 dungeon 段里不会生效（运行时读的是 world.spawn）。' +
        '把这一行移到 world 段下，或直接用 /ld edit 菜单里的「设置出生点」。',
      code: 'spawn-key',
    },
  ];
}

/** 取映射里某个键的值节点（支持多个候选键名）。 */
function entryValue(map: YAMLMap, keys: string[]): unknown {
  for (const item of map.items) {
    const k = scalarText(item.key);
    if (k != null && keys.includes(k)) return item.value;
  }
  return undefined;
}

function scalarText(node: unknown): string | null {
  if (node instanceof Scalar) return String(node.value);
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  return null;
}

function lineOffset(node: unknown): number {
  const range = (node as { range?: [number, number, number] } | null)?.range;
  return range ? range[0] : 0;
}

function lineStartOffset(text: string, offset: number): number {
  const nl = text.lastIndexOf('\n', Math.max(0, offset - 1));
  return nl + 1;
}

// ==================================================================
//  config.yml：复活配置的自相矛盾检查
// ==================================================================

/** 真正算「配了复活方式」的键（源码 Keys.* 的别名合集）。 */
const REVIVE_METHOD_KEYS: Array<{ keys: string[]; label: string }> = [
  { keys: ['延迟', 'delay'], label: '自动复活' },
  { keys: ['id', 'item', '物品'], label: '道具复活' },
  { keys: ['读条', 'cast_time', 'cast-time'], label: '队友救起' },
];

/**
 * 复活系统「配了方式却写 count: 0」时，玩家倒下后没有任何办法起来。
 *
 * <p>表现极具误导性：玩家被切成旁观者、原地不动、看不到复活提示，
 * 而日志里只有一条「已阵亡」—— 看起来就像「复活系统跟摆设一样」。
 */
function checkReviveConfig(text: string): Diagnostic[] {
  const out: Diagnostic[] = [];
  let doc;
  try {
    doc = parseDocument(text, { keepSourceTokens: false });
  } catch {
    return out;
  }
  const root = doc.contents;
  if (!(root instanceof YAMLMap)) return [];
  const revive = entryValue(root, ['revive', '复活']);
  if (!(revive instanceof YAMLMap)) return [];

  const countNode = findKey(revive, ['count', '次数']);
  const countRaw = countNode ? scalarText((countNode.value as Scalar | null) ?? null) : null;
  const count = countRaw == null ? 0 : Number(countRaw);

  const methods: string[] = [];
  for (const section of ['auto', '自动', 'item', '道具', 'ally', '队友']) {
    const sec = entryValue(revive, [section]);
    if (!(sec instanceof YAMLMap)) continue;
    for (const method of REVIVE_METHOD_KEYS) {
      if (findKey(sec, method.keys)) {
        methods.push(method.label);
        break;
      }
    }
  }
  const unique = [...new Set(methods)];

  if (unique.length && count === 0) {
    out.push(
      diagAt(
        text,
        countNode?.key ?? revive.items[0]?.key ?? root.items[0]?.key,
        SEVERITY_ERROR,
        `revive 里配了「${unique.join(' / ')}」，但次数是 0（= 禁止复活）：` +
          '玩家倒下后会被切成旁观者，却没有任何方式能起来，全灭判定还会立刻触发。' +
          '想要复活请把 count 设为正数，或 -1（无限次）。',
        'revive-count',
      ),
    );
  }

  if (unique.length && countRaw == null && count !== -1) {
    // 这条只是提醒：不写 count 等于 0，和上面的错误是同一个后果
    out.push(
      diagAt(
        text,
        revive.items[0]?.key ?? root.items[0]?.key,
        SEVERITY_INFO,
        'revive 段没有写 count，默认是 0（禁止复活）—— 上面的复活方式都不会生效。',
        'revive-count',
      ),
    );
  }

  return out;
}

/**
 * `enable` 与 `hide` 的组合检查。
 *
 * <p>两个键同时出现、且方向相反（停用却又想显示 / 启用却谁都不给看）时，
 * 通常是想错了 —— 提示一句，避免"改了没效果"。
 */
function checkDungeonSwitches(text: string): Diagnostic[] {
  const out: Diagnostic[] = [];
  let doc;
  try {
    doc = parseDocument(text, { keepSourceTokens: false });
  } catch {
    return out;
  }
  const root = doc.contents;
  if (!(root instanceof YAMLMap)) return [];

  const find = (keys: string[]) => findKey(root, keys);
  const boolOf = (node: { value: unknown } | null): boolean | null => {
    const raw = node ? scalarText((node.value as Scalar | null) ?? null) : null;
    if (raw == null) return null;
    const v = raw.trim().toLowerCase();
    if (['true', 'yes', 'on', '是', '开'].includes(v)) return true;
    if (['false', 'no', 'off', '否', '关'].includes(v)) return false;
    return null;
  };

  const enableNode = find(['enable', 'enabled', '启用']);
  const hideNode = find(['hide', 'hidden', '隐藏']);
  const enabled = boolOf(enableNode);
  const hidden = boolOf(hideNode);

  if (enabled === false && hidden === false) {
    out.push(
      diagAt(
        text,
        hideNode?.key ?? enableNode?.key ?? root.items[0]?.key,
        SEVERITY_INFO,
        'enable: false 已经让这个副本进不去也看不到；hide: false 是多余的。',
        'dungeon-switches',
      ),
    );
  }
  if (enabled === false && hidden === true) {
    out.push(
      diagAt(
        text,
        enableNode?.key ?? root.items[0]?.key,
        SEVERITY_INFO,
        '副本已停用（enable: false），hide 无论真假都不影响结果 —— 列表里它显示为屏障。',
        'dungeon-switches',
      ),
    );
  }
  return out;
}

// ==================================================================
//  rewards.yml：随机奖励的「少写一层就静默失效」检查
// ==================================================================

/** 插件真正会读取的奖励键（Keys.* 的别名合集）。 */
const REWARD_KNOWN_KEYS = new Set([
  'type', '类型', 'fixed',
  'items', '物品', 'item', 'id',
  'money', '金钱', '金币',
  'exp', '经验',
  'min_damage', 'minimum_damage', '最低伤害',
  'min_damage_percent', '最低伤害占比',
  'commands', '命令',
  'options', '选项',
  '保底', 'pity',
]);

/**
 * 随机奖励最常见的坑：把选项直接写在奖励名下面，少了 options 这一层。
 * RewardConfig.parseReward 只从 options / 选项 里取选项，
 * 于是 roll() 拿到空 options 直接返回 null —— 奖励名对、脚本也在跑，玩家什么都拿不到，
 * 而且日志里没有任何报错。
 */
function checkRewards(text: string): Diagnostic[] {
  const out: Diagnostic[] = [];
  let doc;
  try {
    doc = parseDocument(text, { keepSourceTokens: false });
  } catch {
    return out;
  }
  const root = doc.contents;
  if (!(root instanceof YAMLMap)) return [];
  const rewards = entryValue(root, ['rewards', '奖励']);
  if (!(rewards instanceof YAMLMap)) return [];

  for (const item of rewards.items) {
    const rewardName = scalarText(item.key);
    if (rewardName == null || !(item.value instanceof YAMLMap)) continue;
    const sec = item.value;
    const typeKey = findKey(sec, ['type', '类型']);
    const typeValue = typeKey ? scalarText((typeKey.value as Scalar | null) ?? null) : null;
    const isRandom =
      typeValue != null && (/^random$/i.test(typeValue) || typeValue === '随机');

    // 1) 非随机奖励却写了选项：说明是想写随机但漏了 type
    const optionsKey = findKey(sec, ['options', '选项']);
    if (!isRandom) {
      if (optionsKey) {
        out.push(diagAt(text, optionsKey.key, SEVERITY_WARN, 'options 只在 type: random 的奖励里生效，这里写了但奖励类型是固定奖励，整个 options 会被忽略。'));
      }
      continue;
    }

    // 2) type: random 但没有 options
    if (!optionsKey) {
      const strayKey = sec.items
        .map((it) => scalarText(it.key))
        .find((k) => k != null && !REWARD_KNOWN_KEYS.has(k));
      out.push(
        diagAt(
          text,
          typeKey?.value ?? sec.items[0]?.key ?? item.key,
          SEVERITY_ERROR,
          'type: random 的奖励没有 options（或 选项）段：解析器只从 options 里取选项，' +
            '现在选项数为 0，抽奖会直接返回空 —— 奖励不发放且不报错。' +
            (strayKey ? ` 看起来「${strayKey}」是想当选项写的，把它移到 options: 下面。` : ''),
          'reward-options-missing',
        ),
      );
      continue;
    }

    // 3) options 里没有任何正权重
    const optionsValue = optionsKey.value;
    if (optionsValue instanceof YAMLMap) {
      const entries: Array<{ name: string; node: YAMLMap; keyNode: unknown }> = [];
      for (const opt of optionsValue.items) {
        const optName = scalarText(opt.key);
        if (optName == null || !(opt.value instanceof YAMLMap)) continue;
        entries.push({ name: optName, node: opt.value, keyNode: opt.key });
      }
      if (entries.length === 0) {
        out.push(diagAt(text, optionsKey.key, SEVERITY_WARN, 'options 是空的，抽奖没有可选分支。'));
      } else {
        const weights = entries.map((e) => {
          const w = findKey(e.node, ['weight', '权重']);
          const raw = w ? scalarText((w.value as Scalar | null) ?? null) : null;
          const n = raw == null ? null : Number(raw);
          return { ...e, weight: n };
        });
        const positive = weights.filter((w) => w.weight != null && w.weight > 0);
        if (positive.length === 0) {
          out.push(
            diagAt(
              text,
              optionsKey.key,
              SEVERITY_WARN,
              'options 里没有任何 weight > 0 的选项：权重默认是 0（写错键名或漏写都会变成 0）。' +
                '这种配置会退化成「所有选项等概率」—— 通常不是你想要的。',
              'reward-weight',
            ),
          );
        } else if (positive.length < weights.length) {
          for (const w of weights) {
            if (w.weight != null && w.weight > 0) continue;
            out.push(
              diagAt(
                text,
                w.keyNode,
                SEVERITY_WARN,
                `选项「${w.name}」的权重是 ${w.weight ?? 0}，永远抽不到。权重默认 0，` +
                  '要让它可抽必须写一个正数 weight。',
                'reward-weight',
              ),
            );
          }
        }
      }
    }
  }
  return out;
}

function findKey(map: YAMLMap, keys: string[]): { key: unknown; value: unknown } | null {
  for (const item of map.items) {
    const k = scalarText(item.key);
    if (k != null && keys.includes(k)) return { key: item.key, value: item.value };
  }
  return null;
}

function diagAt(
  text: string,
  node: unknown,
  severity: DiagnosticSeverity,
  message: string,
  code?: string,
): Diagnostic {
  const offset = lineOffset(node);
  const line = offsetToLine(text, offset);
  const start = lineStartOffset(text, offset);
  const label = node instanceof Scalar && typeof node.value === 'string' ? node.value : '';
  const length = label ? label.length + 1 : 1;
  return {
    range: Range.create(line, offset - start, line, offset - start + length),
    severity,
    source: 'liudungeon',
    message,
    code,
  };
}

// ==================================================================
//  重复定义
// ==================================================================

function checkDuplicateNames(
  self: NonNullable<ReturnType<IndexStore['forFile']>>,
  lines: string[],
): Diagnostic[] {
  const out: Diagnostic[] = [];
  const byFile = new Map<string, number[]>();
  for (const kind of Object.keys(self.defs) as RefKind[]) {
    for (const d of self.defs[kind]) {
      const key = `${d.file}::${kind}::${d.name}`;
      const list = byFile.get(key) ?? [];
      list.push(d.line);
      byFile.set(key, list);
    }
  }
  for (const [key, list] of byFile) {
    if (list.length < 2) continue;
    const [, kind, name] = key.split('::');
    for (const line of list) {
      if (line >= lines.length) continue;
      out.push({
        range: Range.create(line, 0, line, lines[line].length),
        severity: SEVERITY_WARN,
        source: 'liudungeon',
        message: `${REF_LABEL[kind as RefKind]}「${name}」在这个文件里定义了多次，YAML 会以后一个为准。`,
        code: 'duplicate-name',
      });
    }
  }
  return out;
}

function checkRogue(name: string, text: string): Diagnostic[] {
  const doc = parseDocument(text, { intAsBigInt: true });
  if (doc.errors.length || !(doc.contents instanceof YAMLMap)) return [];
  const out: Diagnostic[] = [];
  const read = (path: string) => doc.getIn(path.split('.'));
  const warn = (path: string, message: string) => {
    const node = doc.getIn(path.split('.'), true) ?? doc.contents;
    out.push(diagAt(text, node, DiagnosticSeverity.Error, message, 'rogue-config'));
  };
  function integer(path: string, min: number, max: number): number | undefined {
    const value = read(path);
    if (value === undefined) return;
    if (typeof value === 'bigint' && value >= min && value <= max) return Number(value);
    warn(path, path + ' 需要 ' + min + '～' + max + ' 的整数');
  }
  if (name === 'rogue.yml') {
    if (read('enabled') === false) return [];
    if (typeof read('enabled') !== 'boolean') warn('enabled', '请显式设置 enabled 为 true 或 false');
    const size = integer('size', 11, 31);
    if (size && size % 2 === 0) warn('size', '房间边长必须为奇数');
    const main = integer('main_rooms', 3, 16);
    integer('branches', 0, main ? Math.min(16 - main, (main - 2) * 2) : 13);
    integer('gather_seconds', 0, 15);
    const seed = read('seed');
    if (seed !== undefined && (typeof seed !== 'bigint' ||
        seed < BigInt('-9223372036854775808') || seed > BigInt('9223372036854775807')))
      warn('seed', '请使用有符号 64 位整数种子');
    if (read('endless') !== undefined && typeof read('endless.enabled') !== 'boolean')
      warn('endless', 'endless 段内必须设置 enabled 布尔值');
    if (read('endless.enabled') === true) {
      integer('endless.camp_seconds', 5, 120);
      integer('endless.health_step', 0, 100);
      integer('endless.damage_step', 0, 100);
      integer('endless.scale_cap', 1, 100);
      integer('endless.reward_floors', 0, 100);
    }
  } else {
    integer('weight', 1, 10000);
    integer('limit', 1, 16);
    const type = String(read('type')).toUpperCase();
    if (!['START', 'FIGHT', 'ELITE', 'CACHE', 'BOSS'].includes(type)) warn('type', '未知房间类型');
    if (type === 'CACHE' && !read('reward')) warn('type', '宝库必须配置 reward');
    if (type === 'START' && read('reward')) warn('reward', '出生房不能发放奖励');
    const waves = read('waves');
    if (waves instanceof YAMLMap) {
      if (['START', 'CACHE'].includes(type) && waves.items.length) warn('waves', '出生房和宝库不能配置战斗波次');
      if (waves.items.length > 8) warn('waves', '最多 8 波');
      const last = waves.items[waves.items.length - 1]?.value;
      if (type === 'BOSS' && (!(last instanceof YAMLMap) || !last.items.some(({ value }) =>
          value instanceof YAMLMap && value.get('boss') === true && value.get('count') === BigInt(1))))
        warn('waves', '首领房末波需要 boss: true 且 count: 1');
    } else if (['FIGHT', 'BOSS', 'ELITE'].includes(type)) warn('type', '战斗房需要 waves 映射');
  }
  return out;
}
