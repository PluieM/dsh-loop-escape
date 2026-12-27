/**
 * 工作区进展判定（纯路径与文件哈希工具）。
 *
 * 只结算本会话顶层文件工具的成功写入：写入前基线在 fs intent 阶段抓取，
 * 写入后在 step/end 结算时读取最终内容，并按规范化哈希与已计入集合判断。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

/** 内置排除的目录名：插件自检状态/观察记录目录不能当作交付。 */
const BUILTIN_SEGMENTS = ['_sandbox', '.loop-escape', '.loop_escape']

/** 决策记录文件的默认命名（小写比较），这些文件不能作为承诺的交付目标。 */
const DECISION_RECORD_RE = /^(?:decisions?|decision[-_ ]?log|决策记录)\.(?:md|txt|json|ya?ml)$/i

function isWin() {
  return process.platform === 'win32'
}

/**
 * 将路径转为用于比较的规范绝对路径键。
 * 相对路径按当前工作目录解析；Windows 下统一转小写以匹配文件系统的大小写不敏感语义。
 * 仅做词法规范化，不解析符号链接，也不要求路径存在。
 */
export function pathKey(target) {
  const abs = path.resolve(target)
  return isWin() ? abs.toLowerCase() : abs
}

function toPosix(value) {
  return value.replace(/\\/g, '/')
}

function partKey(value) {
  return isWin() ? value.toLowerCase() : value
}

/**
 * 判断 child 是否位于 root 之内或等于 root。
 * 使用 path.relative 判定，避免前缀字符串比较把同名前缀目录误判为子目录。
 */
export function isWithin(root, child) {
  const rel = path.relative(root, child)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))
}

/** 将忽略规则中的简单通配转为正则：* 不跨目录，** 跨目录，? 匹配单个非斜杠字符。 */
function globToRegExp(glob) {
  let out = '^'
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i]
    if (ch === '*') {
      if (glob[i + 1] === '*') { out += '.*'; i += 1 } else { out += '[^/]*' }
    } else if (ch === '?') {
      out += '[^/]'
    } else if ('\\.+^$()[]{}|'.includes(ch)) {
      out += '\\' + ch
    } else {
      out += ch
    }
  }
  return new RegExp(out + '$', isWin() ? 'i' : '')
}

/**
 * 编译单条 ignoredRoots 条目，支持目录段、相对路径前缀与简单通配。
 * 先统一为 POSIX 斜杠并去掉开头的 ./ 与末尾斜杠：绝对路径按目录前缀匹配；
 * 含 * 或 ? 的相对条目按相对 cwd 路径或基名匹配；含 / 的相对条目按前缀匹配；
 * 其余单段条目匹配任意层级的同名目录段。
 */
function compileIgnoreEntry(entry) {
  const raw = toPosix(String(entry ?? '').trim()).replace(/^\.\//, '').replace(/\/+$/, '')
  if (raw === '') return null
  // 使用已规整的 raw（已 trim 并统一为斜杠）判断绝对路径，避免带首尾空白时误判为相对规则。
  if (path.isAbsolute(raw)) {
    const abs = path.resolve(raw)
    return { kind: 'absolute', abs }
  }
  if (raw.includes('*') || raw.includes('?')) {
    return { kind: 'glob', re: globToRegExp(raw) }
  }
  if (raw.includes('/')) {
    const prefix = partKey(raw)
    return { kind: 'prefix', prefix }
  }
  return { kind: 'segment', seg: partKey(raw) }
}

/**
 * 判断绝对路径是否命中 ignoredRoots、内置排除目录或决策记录文件名。
 * builtin=true 时始终排除内置目录段与决策记录文件；ignoredRoots 规则相对调用方 cwd 解释。
 */
export function isIgnoredPath(absPath, { cwd, ignoredRoots = [], builtin = true } = {}) {
  const abs = path.resolve(absPath)
  const rel = toPosix(path.relative(cwd, abs))
  const segments = rel.split('/').filter(Boolean)
  const base = partKey(path.basename(abs))
  if (builtin) {
    if (segments.some(seg => BUILTIN_SEGMENTS.includes(partKey(seg)))) return true
    if (DECISION_RECORD_RE.test(path.basename(abs))) return true
  }
  for (const raw of ignoredRoots) {
    const rule = compileIgnoreEntry(raw)
    if (!rule) continue
    if (rule.kind === 'absolute') {
      if (isWithin(rule.abs, abs)) return true
    } else if (rule.kind === 'segment') {
      if (segments.some(seg => partKey(seg) === rule.seg)) return true
    } else if (rule.kind === 'glob') {
      if (rule.re.test(rel) || rule.re.test(path.basename(abs))) return true
    } else if (rule.kind === 'prefix') {
      if (partKey(rel) === rule.prefix || partKey(rel).startsWith(rule.prefix + '/')) return true
    }
  }
  return false
}

/**
 * 把 deliverableRoots 解析为绝对路径：相对路径按调用方会话 cwd 解析，空白项被忽略。
 * cwd 缺省或非字符串时回退 process.cwd()，避免 path.resolve 抛出类型异常。
 */
export function resolveRoots(roots, cwd) {
  const base = typeof cwd === 'string' && cwd !== '' ? cwd : process.cwd()
  return (Array.isArray(roots) ? roots : [])
    .filter(r => typeof r === 'string' && r.trim() !== '')
    .map(r => path.resolve(base, r))
}

/** 返回可用的基准工作目录：cwd 必须是字符串，否则回退 process.cwd()。 */
function baseCwd(cwd) {
  return typeof cwd === 'string' && cwd !== '' ? cwd : process.cwd()
}

/**
 * 校验自检承诺的目标路径：必须位于明确配置的 deliverableRoots 内，
 * 不在 ignoredRoots 中，也不是自检/决策记录文件。
 * 只做词法规范化，不解析符号链接；根目录自身不能作为文件目标。
 * @returns {{ok: true, normalized: string} | {ok: false, reason: string}}
 */
export function resolveDeliverableTarget(targetPath, { cwd, deliverableRoots, ignoredRoots = [] } = {}) {
  if (typeof targetPath !== 'string' || targetPath.trim() === '') {
    return { ok: false, code: 'empty-target', reason: 'targetPath must be a non-empty string' }
  }
  const base = baseCwd(cwd)
  const roots = resolveRoots(deliverableRoots, base)
  if (roots.length === 0) {
    return { ok: false, code: 'not-configured', reason: 'deliverableRoots is empty; progress tracking and commit_write are disabled' }
  }
  const raw = targetPath.trim()
  const abs = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(base, raw)
  if (!roots.some(root => isWithin(root, abs) && pathKey(root) !== pathKey(abs))) {
    return { ok: false, code: 'outside-roots', reason: 'targetPath must be a file inside a configured deliverableRoot' }
  }
  if (isIgnoredPath(abs, { cwd: base, ignoredRoots, builtin: true })) {
    return { ok: false, code: 'ignored', reason: 'targetPath is excluded by ignoredRoots or built-in exclusions' }
  }
  return { ok: true, normalized: abs }
}

/**
 * 读取一个文件并计算规范化进展指纹。
 * - 缺失：{kind:'missing'}
 * - 超过 maxHashFileBytes：{kind:'large'}，只观测大小/mtime，不结算进展
 * - 含 NUL 或非法 UTF-8：按原始字节 SHA-256（二进制）
 * - 文本：去 UTF-8 BOM、CRLF/CR 归一化为 LF，移除全部空白后 SHA-256
 * - 非普通文件：{kind:'not-file'}
 * - stat 或读取失败且不属于缺失：{kind:'error', message}
 */
export function inspectFileForProgress(absPath, maxHashFileBytes) {
  let stat
  try {
    stat = fs.statSync(absPath)
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return { kind: 'missing' }
    return { kind: 'error', message: error?.message ?? String(error) }
  }
  if (!stat.isFile()) return { kind: 'not-file' }
  const size = stat.size
  const mtimeMs = stat.mtimeMs
  if (size > maxHashFileBytes) return { kind: 'large', size, mtimeMs }
  let buffer
  try {
    buffer = fs.readFileSync(absPath)
  } catch (error) {
    return { kind: 'error', message: error?.message ?? String(error) }
  }
  if (buffer.includes(0)) {
    return { kind: 'file', mode: 'binary', size, hash: sha256(buffer) }
  }
  let text
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    return { kind: 'file', mode: 'binary', size, hash: sha256(buffer) }
  }
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1)
  const normalized = text.replace(/\r\n?/g, '\n').replace(/\s+/gu, '')
  return { kind: 'file', mode: 'text', size, hash: sha256(Buffer.from(normalized, 'utf8')) }
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

/** 规范化后空文本（或只含空白/BOM/换行）的哈希；新建仅含空白的文件不算进展。 */
export const EMPTY_HASH = sha256(Buffer.from('', 'utf8'))

/** 同一路径的承诺命中：目标为文件本身，或 target 是包含该文件的目录（含其任意层级后代）。 */
export function matchesCommitment(commitmentTarget, filePath) {
  if (!commitmentTarget) return false
  const targetKey = pathKey(commitmentTarget)
  const fileKey = pathKey(filePath)
  return fileKey === targetKey || fileKey.startsWith(targetKey + path.sep)
}
