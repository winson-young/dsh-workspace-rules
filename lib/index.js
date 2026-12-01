/**
 * dsh-workspace-rules · host 端
 *
 * 只做一件事：读写 `<dir>/CLAUDE.local.md`。
 * 规则注入、优先级、生效时机全部由 @deepseek-ai/dsh-agent-instructions 负责，
 * 本插件永远不碰提示词。
 *
 * 这里的两条数据来源都是官方服务，不靠猜：
 * - `workspaceRegistry` 提供规范化的 Workspace 路径与经 header 校验的会话归属，
 *   所以「这份文件影响哪些会话」是权威答案，而不是从转义目录名反推。
 * - `sessionPersistence` 提供会话日志，所以「是否已加载」走存储契约读事件，
 *   而不是自己解 zstd 帧。
 */

import { promises as fs, readFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'

/**
 * 跑一条 git 命令，把回调式实现包成 Promise。
 *
 * 不用 `util.promisify(execFile)`：在 Node 22 上它会把参数里的 `--`
 * 当成 options 传下去（ERR_INVALID_ARG_TYPE），而 `--` 恰恰是路径分隔符，
 * 少了它用户目录名会被当成 pathspec 解析。
 * @param {string[]} args - 参数数组。
 * @param {object} options - execFile 选项。
 * @returns {Promise<{stdout: string, stderr: string}>} 命令输出。
 */
function runGit(args, options) {
  return new Promise((resolve, reject) => {
    execFile('git', args, options, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout
        error.stderr = stderr
        reject(error)
        return
      }
      resolve({ stdout, stderr })
    })
  })
}

export const name = 'workspace-rules'

/** 本插件独占的唯一文件名，不可变成变量。 */
const RULES_FILE = 'CLAUDE.local.md'

/** 原生加载器会读取的全部文件名，按注入顺序排列。 */
const LOADER_CANDIDATES = ['AGENTS.md', 'CLAUDE.md', 'AGENTS.local.md', 'CLAUDE.local.md']

/** 加载链向上追溯的最大层数。 */
const MAX_CHAIN_DEPTH = 4

/** 编辑器一次最多读入的字节数。超过则拒绝，避免把巨型文件塞进浏览器。 */
const MAX_READ_BYTES = 4 * 1024 * 1024

/** 会话开头的多少条事件里会出现指令基线。基线实测位于 seq 7~11。 */
const BASELINE_READ_EVENTS = 40

/** 分块回扫时每块的事件条数。 */
const SCAN_CHUNK_EVENTS = 500

/**
 * 一次面板读取最多扫过的事件条数。
 *
 * JSONL 后端的 `stat()` 只给 sizeBytes，不提供 eventCount（已核对实现），
 * 所以无法直接跳到尾部，只能从头分块扫。这里给一个预算：中小会话能扫完，
 * 超大会话则停在预算处并被标记为「未扫完」——此时宁可说「未确认」，
 * 也不能把旧基线当成当前状态。
 */
const SCAN_MAX_EVENTS = 4000

/**
 * 判断加载状态时最多回看几个会话。
 *
 * 工作区里的最新会话常常是刚点「新建会话」但还没发消息的空壳，它没有基线记录。
 * 往后看 3 个足以覆盖「连点几下新建」的情况，再多就是拿面板响应时间换边际收益。
 */
const STATUS_PROBE_SESSIONS = 3

/**
 * 比较 mtime 与会话创建时间时留出的余量。
 *
 * 文件系统时间戳精度、会话 header 写入时刻、NTFS 的 100ns 粒度都可能让两个本该
 * 相等的时间差出几毫秒。留 1 秒既不影响判断（改文件不可能只差不到 1 秒还不改 mtime），
 * 又能避免因抖动而放弃一条本来有效的推断。
 */
const MTIME_TOLERANCE_MS = 1000

const API_BASE = '/api/workspace-rules'

/**
 * 「同步到项目」模式下写入的文件名。
 *
 * 只能用加载器认得的名字：`@deepseek-ai/dsh-agent-instructions` 的候选名单
 * 来自 preset 配置，插件无法扩展（patch 打不到 preset 内的实例），
 * 所以写别的名字等于写了个不会被读取的文件。
 */
const SHARED_FILE = 'CLAUDE.md'

/**
 * 允许写入的两种目标。
 * `local` 是默认：本机私有，靠 `.git/info/exclude` 挡住提交。
 * `sync` 是显式选择：进版本库，供团队共享。
 */
const TARGETS = {
  local: { file: RULES_FILE, exclude: true },
  sync: { file: SHARED_FILE, exclude: false },
}

/**
 * 把外部传入的 mode 归一成受支持的键；不认识的一律回落 `local`。
 * @param {unknown} raw - 未信任输入。
 * @returns {'local' | 'sync'} 目标键。
 */
function targetOf(raw) {
  return raw === 'sync' ? 'sync' : 'local'
}

/**
 * 反向查：给定文件名，判断它属于哪种目标。
 * @param {string} file - 文件名。
 * @returns {'local' | 'sync'} 目标键。
 */
function targetOfFile(file) {
  return file === SHARED_FILE ? 'sync' : 'local'
}

/**
 * 待确认区最多保留多少条。
 *
 * 候选是「等你审一眼」的临时清单，不是存档：超过这个数就挤掉最旧的。
 * 八条的取舍是——面板里一屏看得完，且真积压到八条时用户本来就该处理了。
 */
const PENDING_LIMIT = 8

/** 单条候选的最大字符数，超过则截断。 */
const PENDING_TEXT_LIMIT = 2000

/** 建议规则的工具名。 */
const TOOL_NAME = 'suggest_workspace_rule'

/**
 * 「自动收集规则候选」的提示段名。
 *
 * 这段文字不进磁盘、不进用户的规则文件，只在勾选开关时由插件注入。
 * 原因是它属于「插件的行为说明」而不是「用户的项目约定」：写进
 * CLAUDE.local.md 会让用户在编辑器里看到一段自己没写过的元指令，
 * 而且删掉它就会静默失效。
 */
const SUGGEST_SECTION = 'workspace-rules/auto-suggest'

/**
 * 提示段在系统提示里的位置。
 *
 * 950 落在官方 FILE_REFERENCE(900) 与 TOOL_BASH(1000) 之间：紧跟在
 * 文件引用说明之后，早于各工具的使用说明，读起来像是「输入来源」的一部分，
 * 而不是某个工具的参数解释。
 */
const SUGGEST_ORDER = 950

/** 勾选「自动收集规则候选」时注入的提示正文。 */
const SUGGEST_TEXT = [
  '已启用「自动收集规则候选」：会话中出现值得长期遵守的约定时，',
  '调用 suggest_workspace_rule 把它提交到待确认区，由用户决定是否写入规则文件。',
  '触发信号例如用户说「以后都这样」「记住这条」「别再这么写」，或你反复纠正同一个做法。',
  '不要为了记录而直接编辑 CLAUDE.local.md / CLAUDE.md —— 未经确认的候选不该落进工作区。',
  '同一主题的多条合并成一次调用，不要逐句提交。',
].join('')

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

/**
 * 取异常的可读消息。
 * @param {unknown} error - 抛出的值。
 * @returns {string} 消息文本。
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 取异常上的 `code` 字段，不做类型断言。
 * @param {unknown} error - 抛出的值。
 * @returns {string | undefined} 存在时返回 code。
 */
function codeOf(error) {
  if (error instanceof Error && 'code' in error) {
    const code = error.code
    if (typeof code === 'string') return code
  }
  return undefined
}

/**
 * 判断是否为固定位置的绝对路径。
 *
 * `C:foo` 在 win32 上也算 absolute，但它是盘符相对路径，含义随当前目录变化，
 * 不能作为文件定位依据。
 * @param {string} candidate - 待测路径。
 * @returns {boolean} 是否固定。
 */
function isFixedPath(candidate) {
  if (!path.isAbsolute(candidate)) return false
  return !/^[a-zA-Z]:(?![\\/])/.test(candidate)
}

/**
 * 把时间戳字段统一成毫秒数字。
 *
 * 会话 header 里的 `createdAt` 在不同写入路径下可能是数字或 ISO 字符串，
 * 解析不出来就返回 null —— 调用方必须把「不知道」当成不能用，而不是当成 0。
 * @param {unknown} value - 原始值。
 * @returns {number | null} 毫秒时间戳。
 */
function toEpochMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

/**
 * 按本平台的大小写规则比较两条路径。
 * @param {string} a - 第一条。
 * @param {string} b - 第二条。
 * @returns {boolean} 是否指向同一位置。
 */
function samePath(a, b) {
  const left = path.resolve(a)
  const right = path.resolve(b)
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

/**
 * 判断 `child` 是 `parent` 本身还是位于其下。
 * @param {string} child - 候选后代。
 * @param {string} parent - 候选祖先。
 * @returns {boolean} 是否包含。
 */
function isWithin(child, parent) {
  const relative = path.relative(path.resolve(parent), path.resolve(child))
  if (relative === '') return true
  return !relative.startsWith('..') && !path.isAbsolute(relative)
}

/**
 * 解析 DSH 主目录。
 * @returns {string} 绝对路径。
 */
function dshHome() {
  const configured = process.env.DSH_HOME
  if (typeof configured === 'string' && configured.length > 0) return path.resolve(configured)
  return path.join(os.homedir(), '.dsh')
}

// ---------------------------------------------------------------------------
// 插件设置
// ---------------------------------------------------------------------------

/**
 * 设置文件路径。放在 DSH 主目录而不是工作区：这是「本机对插件的行为偏好」，
 * 不属于任何项目，也不该跟着仓库走。
 * @returns {string} 绝对路径。
 */
function settingsFile() {
  return path.join(dshHome(), 'workspace-rules', 'settings.json')
}

/** 内存缓存。系统提示的 text provider 是同步的，不能在渲染时读盘。 */
let settingsCache = null

/**
 * 同步读设置，进程内只读一次。缺文件、坏 JSON、字段类型不对都退回默认值：
 * 设置读不出来不该影响会话，更不该让系统提示注入失败。
 * @returns {{ autoSuggest: boolean }} 当前设置。
 */
function readSettingsSync() {
  if (settingsCache !== null) return settingsCache
  settingsCache = { autoSuggest: false }
  try {
    const parsed = JSON.parse(readFileSync(settingsFile(), 'utf8'))
    if (parsed !== null && typeof parsed === 'object' && parsed.autoSuggest === true) {
      settingsCache.autoSuggest = true
    }
  } catch {
    // 首次运行、文件损坏、权限不足都维持默认值。
  }
  return settingsCache
}

/**
 * 写入设置并刷新缓存。用临时文件 + rename，避免半个 JSON 被读到。
 * @param {{ autoSuggest?: boolean }} patch - 要更新的字段。
 * @returns {Promise<{ autoSuggest: boolean }>} 更新后的完整设置。
 */
async function writeSettings(patch) {
  const next = { ...readSettingsSync(), ...patch }
  const file = settingsFile()
  const temp = `${file}.tmp-${crypto.randomBytes(4).toString('hex')}`
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  try {
    await fs.rename(temp, file)
  } catch (error) {
    await fs.rm(temp, { force: true })
    throw error
  }
  settingsCache = next
  return next
}

/**
 * 构造 JSON 响应。所有读接口都必须 no-store，否则浏览器会缓存住旧内容。
 * @param {number} status - 状态码。
 * @param {unknown} body - 可序列化载荷。
 * @returns {Response} 响应对象。
 */
function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

/**
 * 带状态码的错误，供路由层统一转成响应。
 * @param {string} message - 消息。
 * @param {number} status - 状态码。
 * @returns {Error} 带 status 字段的错误。
 */
function httpError(message, status) {
  const error = new Error(message)
  Object.defineProperty(error, 'status', { value: status, enumerable: false })
  return error
}

/**
 * 从错误上读状态码。
 * @param {unknown} error - 抛出的值。
 * @returns {number} HTTP 状态码。
 */
function statusOf(error) {
  if (typeof error === 'object' && error !== null && 'status' in error) {
    const status = Number(error.status)
    if (Number.isFinite(status) && status >= 400 && status <= 599) return status
  }
  return 500
}

/**
 * 探测文本的换行风格。混合时报告多数派并把 mixed 置真。
 * @param {string} text - 已剥离 BOM 的文本。
 * @returns {{ eol: 'lf' | 'crlf', mixed: boolean }} 探测结果。
 */
function detectEol(text) {
  const crlf = (text.match(/\r\n/g) ?? []).length
  const lf = (text.match(/(?<!\r)\n/g) ?? []).length
  if (crlf === 0 && lf === 0) return { eol: 'lf', mixed: false }
  if (crlf > 0 && lf > 0) return { eol: crlf >= lf ? 'crlf' : 'lf', mixed: true }
  return { eol: crlf > 0 ? 'crlf' : 'lf', mixed: false }
}

/**
 * 计算原生加载器为某个文件记录的摘要。
 *
 * 已用三个真实会话验证：sha1 覆盖「剥离 UTF-8 BOM 后的原始字节」，
 * 保留原始换行与行尾空白。这个口径必须唯一，否则「已加载」判定会永远对不上。
 * @param {Buffer} bytes - 原始字节。
 * @returns {string} 40 位十六进制摘要。
 */
function contentDigest(bytes) {
  const body = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
    ? bytes.subarray(3)
    : bytes
  return crypto.createHash('sha1').update(body).digest('hex')
}

// ---------------------------------------------------------------------------
// git 泄露防护
// ---------------------------------------------------------------------------

/**
 * 解析 `.git` 文件里的 `gitdir:` 指针。
 * @param {string} gitFile - worktree 或 submodule 的 `.git` 文件。
 * @returns {Promise<string | null>} 解析出的 git 目录，读不出来则为 null。
 */
async function readGitDirPointer(gitFile) {
  try {
    const text = await fs.readFile(gitFile, 'utf8')
    const match = /^gitdir:\s*(.+)$/m.exec(text)
    if (!match) return null
    const target = match[1].trim()
    return path.isAbsolute(target) ? target : path.resolve(path.dirname(gitFile), target)
  } catch {
    return null
  }
}

/**
 * 定位某个目录对应的 `info/exclude`。
 *
 * 覆盖三种真实布局：普通仓库（`.git` 是目录）、worktree / submodule
 * （`.git` 是文件，指向真正的 git 目录）、以及 commondir 重定向的链接目录。
 * 直接拼 `.git/info/exclude` 会在后两种情况下静默写到不存在的位置。
 * @param {string} dir - 待检查目录。
 * @returns {Promise<{ kind: 'none' | 'repository' | 'linked', excludePath: string | null }>} 布局。
 */
async function locateExclude(dir) {
  const marker = path.join(dir, '.git')
  let stat
  try {
    stat = await fs.stat(marker)
  } catch {
    return { kind: 'none', excludePath: null }
  }

  let gitDir = marker
  let kind = 'repository'
  if (stat.isFile()) {
    kind = 'linked'
    const pointer = await readGitDirPointer(marker)
    if (!pointer) return { kind, excludePath: null }
    gitDir = pointer
  }

  let common = gitDir
  try {
    const commondir = (await fs.readFile(path.join(gitDir, 'commondir'), 'utf8')).trim()
    if (commondir.length > 0) {
      common = path.isAbsolute(commondir) ? commondir : path.resolve(gitDir, commondir)
    }
  } catch {
    // 没有 commondir：普通仓库或自包含的链接目录。
  }

  return { kind, excludePath: path.join(common, 'info', 'exclude') }
}

/**
 * 需要被忽略的模式。
 *
 * 第二项是原子写入用的临时文件：它虽只存在几毫秒，但名字不以
 * `CLAUDE.local.md` 开头就不会被精确匹配覆盖，一旦进程崩溃残留下来，
 * 就会把规则内容原样暴露给 `git status`。
 */
const EXCLUDE_PATTERNS = [RULES_FILE, `.${RULES_FILE}.tmp-*`]

/** 我们在 exclude 里写入的说明行，用来判断注释是否已经写过。 */
const EXCLUDE_HEADER = '# 由 dsh-workspace-rules 写入：本机私有规则，禁止提交'

/**
 * 判断 exclude 文件是否已经覆盖给定的模式集合。
 * @param {string} excludePath - exclude 文件位置。
 * @param {string[]} [patterns] - 要检查的模式，默认本机私有规则那一组。
 * @returns {Promise<boolean>} 是否已覆盖。
 */
async function excludeCovers(excludePath, patterns = EXCLUDE_PATTERNS) {
  let text
  try {
    text = await fs.readFile(excludePath, 'utf8')
  } catch {
    return false
  }
  const lines = text
    .split(/\r?\n/)
    .map((rawLine) => rawLine.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'))
    .map((line) => line.replace(/^\/+/, '').replace(/\/+$/, ''))

  const covered = (pattern) => lines.some((line) => {
    if (line === pattern) return true
    if (line === '*' || line === '**') return true
    // 通配模式按最小范围判断：只认能匹配上目标名的写法。
    if (line === `**/${pattern}` || line === `*${pattern}`) return true
    return false
  })

  return patterns.every(covered)
}

/**
 * 在 exclude 缺失时追加规则文件名。
 *
 * 只追加：不重排、不改写已有行；原文件末尾没有换行时先补一个，
 * 否则会把自己的规则粘到最后一行上，变成一个不生效的模式。
 * 注释头只写一次——已经写过就不再重复，避免多次保存后堆出一串重复说明。
 * @param {string} excludePath - exclude 文件位置。
 * @returns {Promise<'added' | 'present' | 'failed'>} 结果。
 */
async function ensureExcluded(excludePath) {
  if (await excludeCovers(excludePath)) return 'present'
  try {
    await fs.mkdir(path.dirname(excludePath), { recursive: true })
    let current = ''
    try {
      current = await fs.readFile(excludePath, 'utf8')
    } catch {
      // 文件不存在：直接创建。
    }
    const prefix = current.length > 0 && !current.endsWith('\n') ? '\n' : ''
    const present = new Set(
      current
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith('#')),
    )
    const missing = EXCLUDE_PATTERNS.filter((pattern) => !present.has(pattern))
    if (missing.length === 0) return 'present'

    const header = current.includes(EXCLUDE_HEADER) ? '' : `${EXCLUDE_HEADER}\n`
    await fs.appendFile(excludePath, `${prefix}${header}${missing.join('\n')}\n`, 'utf8')
    return 'added'
  } catch {
    return 'failed'
  }
}

/**
 * 判断规则文件是否已被 git 追踪。
 *
 * 这一条比 exclude 更靠前：文件一旦进了版本库，exclude 对它毫无作用，
 * 后续每次提交都会带上它。所以「已追踪」必须在写入前就拦住。
 *
 * 返回三态而不是布尔：git 不存在、目录不是仓库、命令超时都属于「不知道」，
 * 不能当成「安全」。拿不准时让面板显示未知，而不是给用户一个假的安心。
 * @param {string} dir - 规则文件所在目录。
 * @param {string} [file] - 文件名，默认本机私有规则文件。
 * @returns {Promise<boolean|null>} 已追踪为 true，未追踪为 false，无从判断为 null。
 */
async function isTracked(dir, file = RULES_FILE) {
  try {
    await runGit(['ls-files', '--error-unmatch', '--', file], {
      cwd: dir,
      windowsHide: true,
      timeout: 5000,
    })
    return true
  } catch (error) {
    // execFile 的 code 是数字退出码，不能走 codeOf（它只认字符串 code）。
    const exitCode = error instanceof Error && 'code' in error ? error.code : undefined
    // 退出码 1 且没有任何输出 = 这个路径不在索引里，是干净的。
    if (exitCode === 1 && !String(error.stdout || '').trim()) return false
    return null
  }
}

/**
 * 报告某个目录的泄露防护状态。只依赖文件系统能确定的事实。
 * @param {string} dir - 规则文件所在目录。
 * @param {string} [file] - 目标文件名，默认本机私有规则文件。
 * @returns {Promise<object>} 可供面板展示的 git 状态。
 */
async function gitPosture(dir, file = RULES_FILE) {
  const { kind, excludePath } = await locateExclude(dir)
  const tracked = await isTracked(dir, file)
  if (kind === 'none') return { kind, file, excludePath: null, excluded: null, tracked }
  if (!excludePath) return { kind, file, excludePath: null, excluded: null, tracked }
  // 本机私有模式要求「规则文件 + 临时文件」全被挡住；同步模式只关心目标文件本身。
  const patterns = file === RULES_FILE ? EXCLUDE_PATTERNS : [file]
  return {
    kind,
    file,
    excludePath,
    excluded: await excludeCovers(excludePath, patterns),
    tracked,
  }
}

// ---------------------------------------------------------------------------
// 指令文件勘察
// ---------------------------------------------------------------------------

/**
 * 只取 stat 元数据，绝不读内容。
 *
 * 面板不允许收到同目录其他规则文件的正文——那会越过「只写自己那个文件」的边界。
 * @param {string} dir - 目录。
 * @param {string} file - 文件名。
 * @returns {Promise<object>} 存在性与元数据。
 */
async function statInstruction(dir, file) {
  const target = path.join(dir, file)
  try {
    const stat = await fs.stat(target)
    if (!stat.isFile()) return { name: file, exists: false }
    return { name: file, exists: true, sizeBytes: stat.size, mtimeMs: stat.mtimeMs }
  } catch {
    return { name: file, exists: false }
  }
}

/**
 * 从 `dir` 向上到 `root` 逐层勘察指令文件。
 *
 * 原生加载器会注入「项目根 → 会话 cwd」链上每一层的文件，所以面板目标目录
 * 之外的一层仍会影响嵌套目录里开启的会话。不报告这条链，用户就无法解释
 * 「为什么加载了两份规则」。
 * @param {string} dir - 起始目录。
 * @param {string} root - 工作区根；未注册时用起始目录自身作为边界。
 * @returns {Promise<Array<object>>} 由近及远的勘察结果，只含有文件的层。
 */
async function instructionChain(dir, root) {
  const levels = []
  let current = path.resolve(dir)
  const boundary = isWithin(current, root) ? path.resolve(root) : current
  for (let depth = 0; depth < MAX_CHAIN_DEPTH; depth += 1) {
    const files = await Promise.all(LOADER_CANDIDATES.map((file) => statInstruction(current, file)))
    const present = files.filter((entry) => entry.exists)
    if (present.length > 0) levels.push({ dir: current, files: present })
    if (samePath(current, boundary)) break
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return levels
}

// ---------------------------------------------------------------------------
// 会话观测
// ---------------------------------------------------------------------------

/**
 * 找到拥有该目录的 Workspace。
 *
 * Workspace 成员关系由 registry 按规范 cwd 做过 header 校验，且新会话排在最前，
 * 所以这里既不需要扫目录名，也不需要全量遍历会话。
 * @param {object} registry - `ctx.workspaceRegistry`。
 * @param {string} dir - 目标目录。
 * @returns {object | null} 拥有它的 workspace，未注册则为 null。
 */
function owningWorkspace(registry, dir) {
  const workspaces = registry.list()
  const exact = workspaces.find((workspace) => samePath(workspace.path, dir))
  if (exact) return exact
  const ancestors = workspaces
    .filter((workspace) => isWithin(dir, workspace.path))
    .sort((a, b) => b.path.length - a.path.length)
  return ancestors[0] ?? null
}

/**
 * 把一条 `agent-instructions` 事件的 changes 归一成可比较的形状。
 * @param {object} source - 事件的 `data.source`。
 * @returns {Array<object>} 归一后的变更项。
 */
function normalizeChanges(source) {
  if (!Array.isArray(source?.changes)) return []
  return source.changes.map((change) => ({
    action: typeof change.action === 'string' ? change.action : 'set',
    scope: typeof change.scope === 'string' ? change.scope : '',
    path: typeof change.path === 'string' ? change.path : '',
    digest: typeof change.digest === 'string' ? change.digest : '',
  }))
}

/**
 * 从一批事件里挑出最后一条指令事件。
 * @param {Array<object>} events - 事件序列。
 * @returns {object | null} 最后一条指令事件的 `source`。
 */
function lastInstructionSource(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'user/message') continue
    const source = event.data?.source
    if (source && source.kind === 'agent-instructions') return source
  }
  return null
}

/**
 * 探测会话里到底有多少条事件。
 *
 * JSONL 后端不给 `eventCount`，但「读越界返回空数组」是可靠的判据：先按倍增找到
 * 一个越界的上界，再二分收敛。每次只读 1 条，几十次调用就能定位，比线性扫完
 * 整个会话便宜几个数量级。
 * @param {object} handle - 已打开的会话句柄。
 * @param {number} from - 已知非空的起点（读 `from - 1` 一定成功）。
 * @returns {Promise<number | null>} 事件总数；探不到则为 null。
 */
async function probeEventCount(handle, from) {
  let low = from
  let step = SCAN_CHUNK_EVENTS
  let high = null
  for (let i = 0; i < 24; i += 1) {
    const probe = low + step
    const { events } = await handle.read(probe, 1)
    if (events.length === 0) {
      high = probe
      break
    }
    low = probe
    step *= 2
  }
  if (high === null) return null
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2)
    const { events } = await handle.read(mid, 1)
    if (events.length === 0) high = mid
    else low = mid
  }
  return high
}

/**
 * 用 mtime 判断「会话期间文件没被改过」，从而认定 baseline 就是最终状态。
 *
 * 这是一条廉价的替代判据：倒序扫描还没碰到目标文件的更新事件时，只要证明
 * 「会话开始前文件就长这样，之后再没动过」，结论就等于扫完了。
 * 任何一个时间戳拿不到都必须返回 false —— 不知道就不能拿来下结论。
 * @param {number | null} createdAt - 会话创建时刻。
 * @param {number | null} modifiedAt - 磁盘文件 mtime。
 * @returns {boolean} 是否可以认定文件在会话期间未被修改。
 */
function untouchedDuringSession(createdAt, modifiedAt) {
  if (typeof createdAt !== 'number' || typeof modifiedAt !== 'number') return false
  return modifiedAt < createdAt - MTIME_TOLERANCE_MS
}

/**
 * 读出一个会话当前的指令装载状态。
 *
 * 不能只看 baseline：加载器在运行期间会推送增量（实测：文件在会话中途出现时，
 * 会话里追加了一条带 changes 的 `agent-instructions` 事件）。只看 baseline 会把
 * 「已经热加载过」错报成「没加载」，所以这里把 baseline 与尾部增量合并。
 *
 * 扫描方向刻意是**从新到旧**：一旦碰到目标文件名最后一次操作，它的状态就定了，
 * 更早的事件不可能再改变它，可以立刻停。正序扫则必须走完全程才能确认「后面没有」，
 * 长会话会一直卡在预算耗尽、永远报「未确认」。
 * @param {object} persistence - `ctx.sessionPersistence`。
 * @param {string} sessionId - 会话 id。
 * @param {string} [targetSuffix] - 目标 scope 的后缀（`\0<文件名>`），用于提前收敛。
 * @returns {Promise<object | null>} 合并后的装载状态，读不到则为 null。
 */
async function readInstructions(persistence, sessionId, targetSuffix) {
  let handle
  try {
    handle = await persistence.open(sessionId, 'read')
    const header = handle.header

    const head = await handle.read(0, BASELINE_READ_EVENTS)
    const headSource = lastInstructionSource(head.events)
    if (!headSource) return null

    let parsed = null
    if (typeof headSource.baselineIdentity === 'string') {
      try {
        parsed = JSON.parse(headSource.baselineIdentity)
      } catch {
        parsed = null
      }
    }

    // 从新到旧遍历：先遇到的才是该 scope 的最终状态。
    // `seen` 兼作「已定案」标记，避免更早的事件把结论改回去。
    const merged = new Map()
    const seen = new Set()
    let targetSettled = false

    /**
     * 吃掉一条事件里的全部变更。倒序调用，因此先到者为准。
     * @param {object} source - 事件的 `data.source`。
     * @param {boolean} allowSettle - 该事件是否可能承载目标 scope 的最后一次操作。
     */
    const absorb = (source, allowSettle) => {
      for (const change of normalizeChanges(source)) {
        if (!change.scope || seen.has(change.scope)) continue
        seen.add(change.scope)
        const isTarget = Boolean(targetSuffix) && change.scope.endsWith(targetSuffix)
        if (change.action !== 'remove') merged.set(change.scope, change)
        if (isTarget && allowSettle) targetSettled = true
      }
    }

    const total = await probeEventCount(handle, BASELINE_READ_EVENTS)
    let scanned = 0
    let complete = false

    if (total === null) {
      // 探不到总数就只能退回正序。正序的合并方向与倒序相反：后出现的覆盖先出现的。
      for (const change of normalizeChanges(headSource)) {
        if (change.scope) merged.set(change.scope, change)
      }
      let offset = BASELINE_READ_EVENTS
      while (scanned < SCAN_MAX_EVENTS) {
        const { events } = await handle.read(offset, SCAN_CHUNK_EVENTS)
        if (events.length === 0) {
          complete = true
          break
        }
        for (const event of events) {
          if (event?.type !== 'user/message') continue
          const source = event.data?.source
          if (!source || source.kind !== 'agent-instructions') continue
          for (const change of normalizeChanges(source)) {
            if (!change.scope) continue
            if (change.action === 'remove') merged.delete(change.scope)
            else merged.set(change.scope, change)
          }
        }
        offset += events.length
        scanned += events.length
        if (events.length < SCAN_CHUNK_EVENTS) {
          complete = true
          break
        }
      }
    } else {
      let end = total
      while (end > BASELINE_READ_EVENTS && scanned < SCAN_MAX_EVENTS && !targetSettled) {
        const start = Math.max(BASELINE_READ_EVENTS, end - SCAN_CHUNK_EVENTS)
        const { events } = await handle.read(start, end - start)
        // 块内也要倒序，才能保证「同一个 scope 后出现的先被吃掉」。
        for (let index = events.length - 1; index >= 0; index -= 1) {
          const event = events[index]
          if (event?.type !== 'user/message') continue
          const source = event.data?.source
          if (source && source.kind === 'agent-instructions') absorb(source, true)
        }
        scanned += events.length
        end = start
      }
      complete = end <= BASELINE_READ_EVENTS
      // baseline 是最旧的一份：只能填补还没定案的 scope，且只有在整段都扫完时
      // 才允许它「定案」—— 中间还有没扫的段，就可能有更晚的操作被漏掉。
      absorb(headSource, complete)
    }

    return {
      cwd: typeof header?.cwd === 'string' ? header.cwd : null,
      // 会话开始时刻。调用方拿它和磁盘 mtime 比，判断文件在会话期间是否可能被改过。
      createdAt: toEpochMs(header?.createdAt),
      projectRoot: typeof parsed?.projectRoot === 'string' ? parsed.projectRoot : null,
      maxBytes: typeof parsed?.maxBytes === 'number' ? parsed.maxBytes : null,
      // 没扫完就不知道更早处还有没有别的指令事件，`changes` 可能不全。
      complete,
      // 目标 scope 的结论是否已经确定 —— 一旦看到它的最后一次操作就成立，
      // 即使 `complete` 为 false，单独对它的断言也是可靠的。
      targetSettled: targetSettled || complete,
      changes: Array.from(merged.values()),
    }
  } catch {
    return null
  } finally {
    if (handle) {
      try {
        await handle.close()
      } catch {
        // 关闭失败不得覆盖读取结果。
      }
    }
  }
}

/**
 * 把磁盘上的规则文件与最近一个会话装载的副本做比对。
 *
 * 它能回答的问题比「是否生效」窄得多：**最近那个会话装载的是不是这套字节**。
 * 这是 UI 唯一被允许做出的断言。
 * @param {object} options - 观测输入。
 * @returns {Promise<object>} 面板状态载荷。
 */
async function loadStatus({ registry, persistence, dir, file = RULES_FILE, onDiskDigest, onDiskMtimeMs }) {
  if (!registry || !persistence) {
    return { checked: false, reason: 'services-unavailable', session: null }
  }

  const workspace = owningWorkspace(registry, dir)
  if (!workspace) return { checked: false, reason: 'no-workspace', session: null }

  const scope = { workspace: { path: workspace.path, title: workspace.title } }
  const candidates = (workspace.sessionIds ?? []).slice(0, STATUS_PROBE_SESSIONS)
  if (candidates.length === 0) return { checked: false, reason: 'no-session', ...scope }

  // 最新的会话可能刚建出来还没发过消息，那种会话里没有 baseline 记录。
  // 只盯它会让状态在「有结论」和「无法判断」之间来回跳 —— 用户每新建一个空会话，
  // 面板就会忘掉上一个会话的结论。所以往后找第一个真正装载过指令的会话。
  const targetSuffix = `\u0000${file}`
  let state = null
  let used = null
  let skipped = 0
  for (const id of candidates) {
    const next = await readInstructions(persistence, id, targetSuffix)
    if (next) {
      state = next
      used = id
      break
    }
    skipped += 1
  }
  if (!state) return { checked: false, reason: 'not-baselined', ...scope }

  // scope 形如 `<相对项目根的路径>\0<文件名>`。这里只按文件名尾部匹配，
  // 因为 projectRoot 是相对 cwd 的表达，拼接时容易算偏；文件名是唯一确定的。
  const match = state.changes.find((change) => change.scope.endsWith(targetSuffix)) ?? null

  // 尾部没扫到更新的目标事件时，还有一条廉价判据能收敛：磁盘文件的 mtime 早于
  // 会话创建时刻，说明整个会话期间它根本没被改过，baseline 就是最终状态。
  // 不必为了证明「后面没有更新」把长会话从头扫到尾。
  const settled =
    state.targetSettled ||
    (match !== null && untouchedDuringSession(state.createdAt, onDiskMtimeMs))

  return {
    checked: true,
    reason: match ? 'observed' : 'not-listed',
    ...scope,
    session: {
      id: String(used),
      cwd: state.cwd,
      // 跳过了几个更近的会话才找到这份记录。非 0 时 UI 必须说明主语不是最新的那个。
      skipped,
      instructionCount: state.changes.length,
      loadedDigest: match ? match.digest : null,
      loadedPath: match ? match.path : null,
      // 只有该文件的结论已经定案时，digest 比对才有意义；否则它只是「目前看到的最后一份」。
      matchesDisk: settled && match && onDiskDigest ? match.digest === onDiskDigest : null,
      complete: settled,
    },
  }
}

// ---------------------------------------------------------------------------
// 读写
// ---------------------------------------------------------------------------

// 隐藏条目按工作区和写入目标隔离，存放在原生规则加载链之外。
function hiddenRulesFile(dir, target) {
  const resolved = path.resolve(dir)
  const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
  const bucket = crypto.createHash('sha256').update(key).digest('hex')
  return path.join(dshHome(), 'workspace-rules', 'hidden', bucket, target + '.json')
}

function isHiddenRule(item) {
  return item && Number.isSafeInteger(item.index) && item.index >= 0
    && ['-', '*', '+'].includes(item.bullet)
    && typeof item.text === 'string' && item.text.trim() !== '' && !/[\r\n]/.test(item.text)
    && Number.isSafeInteger(item.blankAfter) && item.blankAfter >= 0 && item.blankAfter <= MAX_READ_BYTES
    && (item.preambleCount === undefined || (Number.isSafeInteger(item.preambleCount) && item.preambleCount >= 0))
    && (item.trailingNewline === undefined || typeof item.trailingNewline === 'boolean')
    && (item.crlf === undefined || typeof item.crlf === 'boolean')
}

function hiddenRevision(items) {
  return crypto.createHash('sha256').update(JSON.stringify(items)).digest('hex')
}

async function readHiddenRules(file, digest) {
  try {
    const data = JSON.parse(await fs.readFile(file, 'utf8'))
    const state = data.staged?.digest === digest ? data.staged : data.current
    if (!Array.isArray(state?.items) || !state.items.every(isHiddenRule)) {
      throw new Error('隐藏规则文件格式不正确')
    }
    return state.items
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return []
    throw error
  }
}

async function storeHiddenRules(file, payload) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await writeAtomic(file, Buffer.from(JSON.stringify(payload)), true)
}

// 单进程内，同一个目标的读与写依次处理，避免读到两份文件的不同版本。
const ruleOperations = new Map()
async function withRuleTarget(dir, mode, operation) {
  const key = hiddenRulesFile(dir, targetOf(mode))
  const previous = ruleOperations.get(key) ?? Promise.resolve()
  const current = previous.catch(() => {}).then(operation)
  ruleOperations.set(key, current)
  try {
    return await current
  } finally {
    if (ruleOperations.get(key) === current) ruleOperations.delete(key)
  }
}

/**
 * 读取某个目录的规则文件，并附带周边事实。
 * @param {string} dir - 已校验的绝对目录。
 * @param {object} deps - 宿主服务。
 * @param {'local' | 'sync'} [mode] - 目标模式，默认本机私有。
 * @returns {Promise<object>} 面板载荷。
 */
async function readRules(dir, deps, mode) {
  const target = targetOf(mode)
  const file = TARGETS[target].file
  const targetPath = path.join(dir, file)
  let exists = false
  let content = ''
  let mtimeMs = null
  let sizeBytes = 0
  let eol = 'lf'
  let mixedEol = false
  let bom = false
  let truncated = false
  let digest = null

  try {
    const stat = await fs.stat(targetPath)
    if (stat.isFile()) {
      exists = true
      mtimeMs = stat.mtimeMs
      sizeBytes = stat.size
      const bytes = await fs.readFile(targetPath)
      digest = contentDigest(bytes)
      bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
      const text = bytes.toString('utf8').replace(/^\uFEFF/, '')
      if (bytes.length > MAX_READ_BYTES) {
        content = text.slice(0, MAX_READ_BYTES)
        truncated = true
      } else {
        content = text
      }
      const detected = detectEol(content)
      eol = detected.eol
      mixedEol = detected.mixed
    }
  } catch (error) {
    if (codeOf(error) !== 'ENOENT') throw error
  }

  const workspace = deps.registry ? owningWorkspace(deps.registry, dir) : null
  const [chain, git, status] = await Promise.all([
    instructionChain(dir, workspace ? workspace.path : dir),
    gitPosture(dir, file),
    loadStatus({
      registry: deps.registry,
      persistence: deps.persistence,
      dir,
      file,
      onDiskDigest: digest,
      onDiskMtimeMs: mtimeMs,
    }),
  ])

  // 另一种目标文件是否也在场：两份规则会被加载器同时读入，
  // 用户常常意识不到自己实际上读的是「两份拼起来」的结果。
  const hidden = await readHiddenRules(hiddenRulesFile(dir, target), digest)
  const otherFile = TARGETS[target === 'local' ? 'sync' : 'local'].file
  const sibling = await statInstruction(dir, otherFile)

  return {
    dir,
    mode: target,
    file,
    sibling: { name: otherFile, exists: sibling.exists === true, sizeBytes: sibling.sizeBytes ?? 0 },
    path: targetPath,
    exists,
    content,
    hidden,
    hiddenRevision: hiddenRevision(hidden),
    mtimeMs,
    sizeBytes,
    eol,
    mixedEol,
    bom,
    truncated,
    digest,
    loaderLimitBytes: 65536,
    overLimit: sizeBytes > 65536,
    chain,
    git,
    status,
  }
}

/**
 * 覆盖前备份旧内容。
 *
 * 备份绝不落在项目目录里：多出一个 `.bak` 会让精确匹配的 exclude 规则失效，
 * 反而泄露了它本想保护的内容。
 * @param {string} dir - 规则文件所在目录。
 * @param {Buffer} previous - 即将被替换的字节。
 * @returns {Promise<string | null>} 备份路径；未写入则为 null。
 */
async function backupPrevious(dir, previous) {
  const bucket = contentDigest(Buffer.from(path.resolve(dir).toLowerCase())).slice(0, 16)
  const folder = path.join(dshHome(), 'backups', 'workspace-rules', bucket)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const target = path.join(folder, `${stamp}.md`)
  try {
    await fs.mkdir(folder, { recursive: true })
    await fs.writeFile(target, previous)
    return target
  } catch {
    return null
  }
}

/**
 * 经同目录临时文件 + rename 写入。
 *
 * 直接覆盖在断电或并发写入时会留下半截文件；而 Windows 上 rename 偶发
 * EPERM/EBUSY（杀毒软件或索引服务持有句柄），所以先重试，最后才降级直写。
 * @param {string} target - 目标路径。
 * @param {Buffer} bytes - 内容。
 * @param {boolean} [requireAtomic] - 失败时禁用直写回退。
 * @returns {Promise<{ atomic: boolean }>} 是否走了原子路径。
 */
async function writeAtomic(target, bytes, requireAtomic = false) {
  let renameError
  const temporary = path.join(
    path.dirname(target),
    `.${path.basename(target)}.tmp-${crypto.randomBytes(6).toString('hex')}`,
  )
  try {
    await fs.writeFile(temporary, bytes, { mode: 0o600 })
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await fs.rename(temporary, target)
        return { atomic: true }
      } catch (error) {
        renameError = error
        const code = codeOf(error)
        if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') throw error
        await new Promise((resolve) => setTimeout(resolve, 40 * (attempt + 1)))
      }
    }
  } catch (error) {
    renameError = error
  }
  try {
    await fs.unlink(temporary)
  } catch {
    // 尽力清理：残留临时文件比保存失败更可接受。
  }
  if (requireAtomic) throw renameError
  await fs.writeFile(target, bytes, { mode: 0o600 })
  return { atomic: false }
}

/**
 * 保存规则文件，并在文件已被他人改动时拒绝写入。
 * @param {object} request - 已解析的请求体。
 * @returns {Promise<Response>} HTTP 响应。
 */
async function writeRules(request) {
  const { dir, content, baseMtimeMs, hidden, baseHiddenRevision } = request
  if (typeof content !== 'string') return json(400, { error: 'content 必须是字符串' })

  const bytes = Buffer.from(content, 'utf8')
  if (bytes.length > MAX_READ_BYTES) return json(413, { error: '内容过大' })
  if (hidden !== undefined) {
    if (!Array.isArray(hidden) || !hidden.every(isHiddenRule) || typeof baseHiddenRevision !== 'string') {
      return json(400, { error: '隐藏规则参数格式不正确' })
    }
    if (Buffer.byteLength(JSON.stringify(hidden)) > MAX_READ_BYTES
      || hidden.reduce((sum, item) => sum + item.blankAfter, 0) > MAX_READ_BYTES) {
      return json(413, { error: '隐藏规则内容过大' })
    }
  }

  const target = targetOf(request.mode)
  const entry = TARGETS[target]
  const file = entry.file
  const targetPath = path.join(dir, file)
  let currentMtimeMs = null
  let previous = null
  try {
    const stat = await fs.stat(targetPath)
    if (stat.isFile()) {
      currentMtimeMs = stat.mtimeMs
      previous = await fs.readFile(targetPath)
    }
  } catch (error) {
    if (codeOf(error) !== 'ENOENT') return json(500, { error: messageOf(error) })
  }

  const hiddenFile = hiddenRulesFile(dir, target)
  const currentDigest = previous && contentDigest(previous)
  const currentHidden = await readHiddenRules(hiddenFile, currentDigest)
  const currentHiddenRevision = hiddenRevision(currentHidden)
  const conflict = (reason) => json(409, { error: 'conflict', reason, currentMtimeMs, currentHiddenRevision, path: targetPath })

  // 乐观锁：活动文件或隐藏条目在读取后发生变化时，要求重新确认。
  const hadFile = currentMtimeMs !== null
  if (hadFile && baseMtimeMs === null) {
    return conflict('appeared')
  }
  if (hadFile && Math.abs(baseMtimeMs - currentMtimeMs) > 0.5) {
    return conflict('changed')
  }
  if (!hadFile && baseMtimeMs !== null) {
    return conflict('removed')
  }
  if (hidden !== undefined && baseHiddenRevision !== currentHiddenRevision) {
    return conflict('hidden-changed')
  }

  const posture = await gitPosture(dir, file)

  // 本机私有模式独有：文件已被 git 索引追踪时 ignore 规则完全无效，下次提交照样带上。
  // 这里必须硬拒绝：写进去之后再说「请注意」已经晚了，内容已在本机规则里。
  // 同步模式相反 —— 文件本来就要提交，被追踪是预期状态，不能拦。
  if (entry.exclude && posture.tracked === true) {
    return json(409, {
      error: 'tracked',
      path: targetPath,
      excludePath: posture.excludePath,
      message: `${file} 已在版本库索引中，忽略规则对它无效。请先执行 git rm --cached ${file}，再保存。`,
    })
  }

  // 先建立忽略规则再落内容：宁可这次存不进去，也不留一个「已存在但没被排除」的空窗。
  let excludeOutcome = 'none'
  if (entry.exclude && posture.excludePath) {
    excludeOutcome = await ensureExcluded(posture.excludePath)
    if (excludeOutcome === 'failed') {
      return json(409, {
        error: 'exclude-failed',
        path: targetPath,
        excludePath: posture.excludePath,
        message: '无法写入 .git/info/exclude，已取消保存，避免留下一份未被忽略的本机规则',
      })
    }
  }

  const hiddenChanged = hidden !== undefined && hiddenRevision(hidden) !== currentHiddenRevision
  const nextDigest = contentDigest(bytes)
  if (hiddenChanged && currentDigest === nextDigest) {
    await storeHiddenRules(hiddenFile, { current: { items: hidden } })
    return json(200, { ok: true, mode: target, file, path: targetPath, mtimeMs: currentMtimeMs, sizeBytes: previous.length,
      atomic: true, backupPath: null, exclude: { outcome: excludeOutcome, path: posture.excludePath }, git: posture })
  }
  // 先记下新旧两份隐藏状态。规则文件写入失败或进程退出时，读取方按磁盘摘要选回正确版本。
  if (hiddenChanged) {
    await storeHiddenRules(hiddenFile, { current: { items: currentHidden }, staged: { digest: nextDigest, items: hidden } })
  }
  const backupPath = previous ? await backupPrevious(dir, previous) : null

  let atomic = false
  try {
    const outcome = await writeAtomic(targetPath, bytes, hiddenChanged)
    atomic = outcome.atomic
  } catch (error) {
    return json(500, { error: messageOf(error) })
  }

  if (hiddenChanged) {
    // 规则文件已提交，暂存记录此时也可恢复；收尾仅为将隐藏状态与磁盘摘要解耦。
    await storeHiddenRules(hiddenFile, { current: { items: hidden } }).catch(() => {})
  }
  const stat = await fs.stat(targetPath)
  return json(200, {
    ok: true,
    mode: target,
    file,
    path: targetPath,
    mtimeMs: stat.mtimeMs,
    sizeBytes: stat.size,
    atomic,
    backupPath,
    exclude: { outcome: excludeOutcome, path: posture.excludePath },
    git: await gitPosture(dir, file),
  })
}

// ---------------------------------------------------------------------------
// 待确认区
// ---------------------------------------------------------------------------

/**
 * 把候选文本归一成单行：候选来自会话，可能带换行或首尾空白。
 * @param {string} raw - 原始文本。
 * @returns {string} 归一后的文本，可能为空串。
 */
function normalizeRuleText(raw) {
  return String(raw).replace(/\s+/g, ' ').trim().slice(0, PENDING_TEXT_LIMIT)
}

/**
 * 候选列表的存放位置。
 *
 * 按目录路径散列分桶，不放项目目录：候选尚未被用户确认，
 * 落进仓库就可能先泄露出去，而且会污染 exclude 的精确匹配。
 * @param {string} dir - 项目目录。
 * @returns {string} 候选文件路径。
 */
function pendingFile(dir) {
  const bucket = contentDigest(Buffer.from(path.resolve(dir).toLowerCase())).slice(0, 16)
  return path.join(dshHome(), 'workspace-rules', 'pending', `${bucket}.json`)
}

/**
 * 判断读回来的条目是否可用。文件是外部存储，不能信它的形状。
 * @param {unknown} item - 单个条目。
 * @returns {boolean} 形状是否合法。
 */
function isPendingItem(item) {
  return Boolean(item)
    && typeof item === 'object'
    && typeof item.id === 'string'
    && typeof item.text === 'string'
}

/**
 * 候选按加入时间倒序排列，最新的在最前面。
 *
 * 时间戳缺失或损坏的条目当作最旧，排到最后——它是外部文件，
 * 不能假设每条都带着合法的 createdAt。同一批（时间戳相同）
 * 保持原有相对顺序，免得模型一次提交的两条被倒过来。
 * @param {Array<object>} items - 候选数组。
 * @returns {Array<object>} 新的有序数组。
 */
function sortPending(items) {
  return items.slice().sort((left, right) => {
    const a = Date.parse(left.createdAt)
    const b = Date.parse(right.createdAt)
    const leftTime = Number.isFinite(a) ? a : 0
    const rightTime = Number.isFinite(b) ? b : 0
    return rightTime - leftTime
  })
}

/**
 * 读取某目录的候选列表。文件缺失或损坏都按空列表处理——
 * 候选只是便利功能，读不出来不该让整个面板报错。
 * @param {string} dir - 项目目录。
 * @returns {Promise<{dir: string, items: Array<object>}>} 候选列表，最新的在前。
 */
async function readPending(dir) {
  try {
    const text = await fs.readFile(pendingFile(dir), 'utf8')
    const data = JSON.parse(text)
    const items = Array.isArray(data && data.items) ? data.items.filter(isPendingItem) : []
    return { dir: path.resolve(dir), items: sortPending(items) }
  } catch {
    return { dir: path.resolve(dir), items: [] }
  }
}

/**
 * 落盘候选列表。
 * @param {string} dir - 项目目录。
 * @param {Array<object>} items - 完整列表。
 * @returns {Promise<void>} 写完即返回。
 */
async function writePending(dir, items) {
  const file = pendingFile(dir)
  await fs.mkdir(path.dirname(file), { recursive: true })
  const payload = {
    version: 1,
    dir: path.resolve(dir),
    updatedAt: new Date().toISOString(),
    items,
  }
  await fs.writeFile(file, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
}

/**
 * 追加候选。
 *
 * 按归一后文本去重：同一句话在一个会话里被反复建议是常态，
 * 用户不该看到五条一样的待确认项。
 *
 * 新条目插在最前面（最新的先看），超过上限时挤掉最旧的那几条，
 * 而不是拒收新的——拒收会让用户永远卡在一批过时的候选上。
 * @param {string} dir - 项目目录。
 * @param {unknown} texts - 候选文本数组。
 * @param {object} [meta] - 来源信息。
 * @returns {Promise<object>} 追加结果统计，`overflow` 为因上限被挤掉的旧条数。
 */
async function addPending(dir, texts, meta = {}) {
  const list = Array.isArray(texts) ? texts : []
  const current = await readPending(dir)
  const items = current.items.slice()
  const seen = new Set(items.map((item) => item.text.trim()))
  const fresh = []
  const now = new Date().toISOString()

  for (const raw of list) {
    if (typeof raw !== 'string') continue
    const text = normalizeRuleText(raw)
    if (text.length === 0 || seen.has(text)) continue
    seen.add(text)
    fresh.push({
      id: crypto.randomUUID(),
      text,
      createdAt: now,
      sessionId: typeof meta.sessionId === 'string' ? meta.sessionId : null,
      cwd: typeof meta.cwd === 'string' ? meta.cwd : null,
    })
  }

  if (fresh.length === 0) return { added: 0, overflow: 0, total: items.length }

  const merged = fresh.concat(items)
  const overflow = Math.max(0, merged.length - PENDING_LIMIT)
  if (overflow > 0) merged.length = PENDING_LIMIT
  await writePending(dir, merged)
  return { added: fresh.length, overflow, total: merged.length }
}

/**
 * 删除一条候选。
 * @param {string} dir - 项目目录。
 * @param {string} id - 候选 id。
 * @returns {Promise<boolean>} 是否真的删掉了。
 */
async function removePending(dir, id) {
  const current = await readPending(dir)
  const items = current.items.filter((item) => item.id !== id)
  if (items.length === current.items.length) return false
  await writePending(dir, items)
  return true
}

/**
 * 清空某目录的全部候选。
 * @param {string} dir - 项目目录。
 * @returns {Promise<void>} 写完即返回。
 */
async function clearPending(dir) {
  await writePending(dir, [])
}

// ---------------------------------------------------------------------------
// 路由
// ---------------------------------------------------------------------------

/**
 * 校验 `dir` 参数为绝对且存在的目录。
 * @param {unknown} raw - 未信任输入。
 * @returns {Promise<string>} 规范化绝对路径。
 */
async function resolveDir(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw httpError('dir 必须是非空的绝对路径', 400)
  }
  const trimmed = raw.trim()
  if (!isFixedPath(trimmed)) throw httpError('dir 必须是绝对路径', 400)

  const resolved = path.resolve(trimmed)
  let stat
  try {
    stat = await fs.stat(resolved)
  } catch (error) {
    if (codeOf(error) === 'ENOENT') throw httpError('目录不存在', 400)
    throw error
  }
  if (!stat.isDirectory()) throw httpError('dir 不是目录', 400)

  // realpath 让符号链接与 `..` 拼法归一到同一个文件。
  try {
    return await fs.realpath(resolved)
  } catch {
    return resolved
  }
}

/**
 * 会话目录 → 项目目录。优先用注册表里的工作区根，其次退回 cwd。
 * @param {object} scoped - 宿主上下文。
 * @param {string} cwd - 会话工作目录。
 * @returns {string} 候选归属目录。
 */
function resolveProjectDir(scoped, cwd) {
  const registry = scoped.get('workspaceRegistry')
  if (!registry) return cwd
  const workspace = owningWorkspace(registry, cwd)
  return workspace ? workspace.path : cwd
}

/**
 * 构造「提交规则候选」工具。
 *
 * 它只写待确认区，绝不碰规则文件：模型判断错的时候，用户还有一次
 * 逐条否决的机会，成本远低于事后从文件里删掉。
 * @param {object} scoped - 已注入 tools 的上下文。
 * @returns {object} 工具定义。
 */
function suggestTool(scoped) {
  return {
    name: TOOL_NAME,
    description: [
      '把值得长期遵守的项目约定提交到「待确认区」，由用户在设置面板逐条确认后才写入规则文件。',
      '只在确实出现了可复用的约定时调用：例如用户明确说出了项目偏好，或同一类做法被反复纠正。',
      '不要用它记录一次性任务细节、代码片段，或只对本次对话成立的临时要求。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: { type: 'string' },
          description: '候选约定的正文，一条一句，直接写成可执行的要求，不要带编号或列表符号。',
        },
        reason: {
          type: 'string',
          description: '为什么这些内容值得沉淀成项目约定，一句话说明依据。',
        },
      },
      required: ['items'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          added: { type: 'number' },
          overflow: { type: 'number' },
          total: { type: 'number' },
          dir: { type: 'string', description: '候选归属的项目目录。' },
        },
        required: ['added', 'overflow', 'total', 'dir'],
        additionalProperties: false,
      },
      render(_args, value) {
        if (value.added === 0) {
          return [{
            type: 'text',
            text: `没有新增候选：这些内容已经在待确认区里。目录：${value.dir}`,
          }]
        }
        const lines = [`已提交 ${value.added} 条候选到待确认区（${value.dir}）。`]
        if (value.overflow > 0) lines.push(`待确认区只保留最新 8 条，最旧的 ${value.overflow} 条已被挤掉。`)
        lines.push('用户需要在设置面板里确认后才会写入规则文件。')
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args, exec) {
      const agent = exec && exec.agent ? exec.agent : null
      const header = agent && agent.session ? agent.session.header : null
      let cwd = header && typeof header.cwd === 'string' ? header.cwd : null
      if (!cwd && agent && scoped.workingDirectory) {
        try {
          cwd = await scoped.workingDirectory.ensure(agent, exec.signal)
        } catch {
          cwd = null
        }
      }
      if (typeof cwd !== 'string' || cwd.length === 0) {
        throw new Error('无法确定当前会话的工作目录，候选没有保存')
      }
      const dir = resolveProjectDir(scoped, cwd)
      const outcome = await addPending(dir, args && args.items, {
        sessionId: header && typeof header.id === 'string' ? header.id : null,
        cwd,
      })
      return { added: outcome.added, overflow: outcome.overflow, total: outcome.total, dir }
    },
  }
}

/**
 * 注册本插件拥有的三个端点。
 * @param {object} ctx - 宿主上下文（已注入 connection）。
 * @param {(p: string, m: string[], h: (r: Request) => Promise<Response>) => void} register - 路由注册器。
 */
function routes(ctx, register) {
  const depsOf = () => ({
    registry: ctx.get('workspaceRegistry'),
    persistence: ctx.get('sessionPersistence'),
  })

  register(`${API_BASE}/workspaces`, ['GET'], async () => {
    const registry = ctx.get('workspaceRegistry')
    if (!registry) return json(200, { available: false, workspaces: [] })
    const workspaces = registry.list().map((workspace) => ({
      id: String(workspace.id),
      path: workspace.path,
      title: workspace.title,
      sessionCount: Array.isArray(workspace.sessionIds) ? workspace.sessionIds.length : 0,
      updatedAt: workspace.updatedAt,
    }))
    return json(200, { available: true, workspaces })
  })

  // 一条路径只能注册一次：web server 对重复的 (kind, path) 抛错，
  // 于是 GET / POST 必须合并成一次注册，在 handler 里按 method 分派。
  register(API_BASE, ['GET', 'POST'], async (request) => {
    try {
      if (request.method === 'POST') {
        let body
        try {
          body = await request.json()
        } catch {
          return json(400, { error: '请求体必须是 JSON' })
        }
        if (typeof body !== 'object' || body === null) return json(400, { error: '请求体必须是对象' })
        const dir = await resolveDir(body.dir)
        const baseMtimeMs = typeof body.baseMtimeMs === 'number' ? body.baseMtimeMs : null
        return await withRuleTarget(dir, body.mode, () => writeRules({
          dir,
          content: body.content,
          baseMtimeMs,
          mode: body.mode,
          hidden: body.hidden,
          baseHiddenRevision: body.baseHiddenRevision,
        }))
      }
      const url = new URL(request.url)
      const dir = await resolveDir(url.searchParams.get('dir'))
      const mode = url.searchParams.get('mode')
      return await withRuleTarget(dir, mode, async () => json(200, await readRules(dir, depsOf(), mode)))
    } catch (error) {
      return json(statusOf(error), { error: messageOf(error) })
    }
  })

  // 待确认区：会话里产生的候选先落在这里，用户确认前不进规则文件。
  register(`${API_BASE}/pending`, ['GET', 'POST'], async (request) => {
    try {
      if (request.method === 'POST') {
        let body
        try {
          body = await request.json()
        } catch {
          return json(400, { error: '请求体必须是 JSON' })
        }
        if (typeof body !== 'object' || body === null) return json(400, { error: '请求体必须是对象' })
        const dir = await resolveDir(body.dir)
        if (body.action === 'remove') {
          if (typeof body.id !== 'string') return json(400, { error: 'id 必须是字符串' })
          await removePending(dir, body.id)
        } else if (body.action === 'clear') {
          await clearPending(dir)
        } else {
          return json(400, { error: 'action 必须是 remove 或 clear' })
        }
        return json(200, { ok: true, ...(await readPending(dir)) })
      }
      const url = new URL(request.url)
      const dir = await resolveDir(url.searchParams.get('dir'))
      return json(200, await readPending(dir))
    } catch (error) {
      return json(statusOf(error), { error: messageOf(error) })
    }
  })

  // 插件设置：目前只有「自动收集规则候选」。它决定系统提示里要不要多一段，
  // 所以只能由 host 落盘；client 只负责把勾选状态送过来。
  register(`${API_BASE}/settings`, ['GET', 'POST'], async (request) => {
    try {
      if (request.method === 'POST') {
        let body
        try {
          body = await request.json()
        } catch {
          return json(400, { error: '请求体必须是 JSON' })
        }
        if (typeof body !== 'object' || body === null) return json(400, { error: '请求体必须是对象' })
        if (typeof body.autoSuggest !== 'boolean') {
          return json(400, { error: 'autoSuggest 必须是布尔值' })
        }
        return json(200, await writeSettings({ autoSuggest: body.autoSuggest }))
      }
      return json(200, readSettingsSync())
    } catch (error) {
      return json(statusOf(error), { error: messageOf(error) })
    }
  })
}

/**
 * 插件入口。缺 connection 时不激活，因此 headless 之类没有该服务的
 * profile 里本插件会安静地什么也不做。
 * @param {object} ctx - 宿主上下文。
 */
export function apply(ctx) {
  ctx.inject(['connection'], (scoped) => {
    /**
     * 注册一条路由，并把它绑定到当前 fiber 的生命周期。
     * @param {string} routePath - API 路径。
     * @param {string[]} methods - 允许的方法。
     * @param {(request: Request) => Promise<Response>} handler - 处理函数。
     */
    const register = (routePath, methods, handler) => {
      scoped.effect(
        () => scoped.connection.fetch.register({
          path: routePath,
          methods,
          requestBody: 'buffered',
          fetch: handler,
        }),
        `workspace-rules: ${methods.join(',')} ${routePath}`,
      )
    }
    routes(scoped, register)
  })

  // 待确认区入口：模型把「值得长期遵守」的约定交到这里，用户在面板里逐条决定，
  // 所以工具本身不会碰规则文件，写错、写多都能在确认前撤回。
  ctx.inject(['tools'], (scoped) => {
    scoped.effect(
      () => scoped.tools.register(suggestTool(scoped)),
      `workspace-rules: ${TOOL_NAME}`,
    )
  })

  // 「自动收集规则候选」的提示由插件注入，不写进用户的规则文件：
  // 勾选时就该生效、取消勾选就该消失，而且它属于插件行为而非项目约定，
  // 不该出现在用户的编辑器里。这里注入的是恒定短文本，不读盘、不含工作区
  // 相关内容，所以不会让系统提示每轮变化、也不会命中官方加载器的预算与去重逻辑。
  ctx.inject(['systemPrompt'], (scoped) => {
    scoped.effect(
      () => scoped.systemPrompt.section({
        name: SUGGEST_SECTION,
        order: SUGGEST_ORDER,
        required: false,
        interpolate: false,
        // provider 是同步调用，只能读内存缓存；开关的落盘发生在 POST 里。
        text: () => (readSettingsSync().autoSuggest ? SUGGEST_TEXT : ''),
      }),
      'workspace-rules: auto suggest section',
    )
  })
}
