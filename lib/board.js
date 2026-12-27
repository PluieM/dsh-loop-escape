/**
 * 交付物看板镜像：从 Timeline 会话记录（plugin:timeline/*）派生，并提供卡片声明核验。
 * 纯函数、无宿主依赖；所有输入对象不被修改。
 */
import { resolveDeliverableTarget, inspectFileForProgress, EMPTY_HASH, pathKey } from './delivery.js'

/** 卡片 details 首部的交付绑定行：target: <相对或绝对路径>（# 不是注释，是路径的一部分） */
const TARGET_LINE = /^\s*target\s*:\s*(.+?)\s*$/i

/** 从 details 解析 target 绑定（按出现顺序去重，上限 max）。只认首部连续行：遇到第一个非 target 非空行即停止。 */
export function parseTargets(details, max = 8) {
  if (typeof details !== 'string' || details === '') return []
  const out = []
  const limit = Number.isSafeInteger(max) && max >= 1 ? max : 8
  for (const line of details.split(/\r?\n/)) {
    if (line.trim() === '') { if (out.length === 0) continue; else break }
    const m = TARGET_LINE.exec(line)
    if (!m) break
    const target = m[1].trim()
    if (target !== '' && !out.includes(target) && out.length < limit) out.push(target)
  }
  return out
}

/** 空白镜像。pendingImport 对应 Timeline 投影的 preparedImport（等待 import-ready 的导入树）。 */
export function emptyBoard() { return { trees: {}, activeTreeId: null, pendingImport: null } }

/** Timeline 落盘状态白名单（dsh-timeline/src/records.ts:15）。 */
const BOARD_STATUSES = new Set(['pending', 'active', 'paused', 'blocked', 'done', 'retired'])

/** 从一条 Timeline 任务对象取镜像所需字段；形状不合法返回 null。 */
function toBoardTask(task, maxTargets) {
  if (!task || typeof task.id !== 'string' || !BOARD_STATUSES.has(task.status)) return null
  return {
    id: task.id, parent: task.parent ?? null, title: String(task.title ?? ''),
    status: task.status, done: Array.isArray(task.done) ? [...task.done] : [0, 1],
    note: typeof task.note === 'string' ? task.note : '',
    targets: parseTargets(task.details, maxTargets),
  }
}

/** 把整棵 Timeline 树转成镜像树；形状不合法返回 null。 */
function toBoardTree(tree, seq, maxTargets) {
  if (!tree || typeof tree.id !== 'string' || !Array.isArray(tree.tasks)) return null
  const tasks = {}
  for (const t of tree.tasks) {
    const mirrored = toBoardTask(t, maxTargets)
    if (mirrored) tasks[mirrored.id] = mirrored
  }
  return { id: tree.id, title: String(tree.title ?? ''), updatedSeq: seq, tasks }
}

/**
 * 把一条 plugin:timeline/* 事件折入镜像；不可识别或不合法的事件返回原引用（调用方据 Object.is 判断未变）。
 * 支持的记录类型：tree（整树替换/追加并激活）、select（切换活动树）、import / import-ready（导入恢复，语义同 Timeline 投影）、remove（删除树）。
 * 只有 tree 且 receipt 非 null 才是实质更新（见 §3.4 第 2 步）。
 */
export function foldBoard(recordType, data, board, seq, maxTargets = 8) {
  // 数组不是合法记录载荷（typeof [] === 'object'），按非法输入原样返回
  if (!data || typeof data !== 'object' || Array.isArray(data)) return board
  const base = board ?? emptyBoard()
  if (recordType === 'plugin:timeline/tree') {
    const nextTree = toBoardTree(data.tree, seq, maxTargets)
    if (!nextTree) return board
    return { ...base, trees: { ...base.trees, [nextTree.id]: nextTree }, activeTreeId: nextTree.id }
  }
  if (recordType === 'plugin:timeline/select') {
    if (typeof data.treeId !== 'string' || !base.trees[data.treeId]) return board
    return { ...base, activeTreeId: data.treeId }
  }
  if (recordType === 'plugin:timeline/import' || recordType === 'plugin:timeline/import-ready') {
    const pending = base.pendingImport
    if (recordType === 'plugin:timeline/import-ready') {
      if (!pending || pending.callId !== data.callId) return board
      const nextTree = toBoardTree(pending.tree, seq, maxTargets)
      if (!nextTree) return board
      // 与 Timeline 投影 applyTree 的 reused 语义一致：同 id 树已存在时导入不覆盖镜像里的现有树（投影用 before ?? data.tree）
      const tree = base.trees[nextTree.id] ?? nextTree
      return { ...base, trees: { ...base.trees, [tree.id]: tree }, activeTreeId: tree.id, pendingImport: null }
    }
    if (data.prepared === true) {
      if (typeof data.callId !== 'string' || !toBoardTree(data.tree, seq, maxTargets)) return board
      return { ...base, pendingImport: { callId: data.callId, tree: data.tree } }
    }
    const nextTree = toBoardTree(data.tree, seq, maxTargets)
    if (!nextTree) return board
    // 同上：导入不覆盖同 id 的现有镜像树
    const tree = base.trees[nextTree.id] ?? nextTree
    return { ...base, trees: { ...base.trees, [tree.id]: tree }, activeTreeId: tree.id }
  }
  if (recordType === 'plugin:timeline/remove') {
    if (typeof data.treeId !== 'string' || !base.trees[data.treeId]) return board
    // 与 Timeline 投影一致的上下文回退：先取被删树在显示顺序中的后继，没有再取最后一个
    const order = Object.keys(base.trees)
    const index = order.indexOf(data.treeId)
    const rest = order.filter(id => id !== data.treeId)
    const trees = { ...base.trees }
    delete trees[data.treeId]
    const activeTreeId = base.activeTreeId === data.treeId
      ? (order[index + 1] && trees[order[index + 1]] ? order[index + 1] : (rest.at(-1) ?? null))
      : base.activeTreeId
    return { ...base, trees, activeTreeId }
  }
  return board
}

/** 取当前应核验的树：优先 activeTreeId，其次 updatedSeq 最大者；都没有返回 null。 */
export function activeTreeOf(board) {
  if (!board || !board.trees) return null
  if (board.activeTreeId && board.trees[board.activeTreeId]) return board.trees[board.activeTreeId]
  const all = Object.values(board.trees)
  if (all.length === 0) return null
  return all.reduce((best, t) => (t.updatedSeq > best.updatedSeq ? t : best))
}

/** 叶子卡：status 不为 retired 且没有子卡（子卡以 parent 指向它）。 */
export function leafTasks(tree) {
  if (!tree || !tree.tasks) return []
  const hasChild = new Set()
  for (const t of Object.values(tree.tasks)) { if (t.parent && t.parent !== t.id) hasChild.add(t.parent) }
  return Object.values(tree.tasks).filter(t => t.status !== 'retired' && !hasChild.has(t.id))
}

/**
 * 比较同一棵树在一条更新前后的镜像任务，返回内容确有变化的卡片 id 列表。
 * 用于 boardChangedTaskIds（§3.4 第 4 步）：paused/blocked 只在卡片本身被改动过时才采信。
 * 只看镜像保留的字段（不含 details 原文，但 targets 已由 details 解析）。
 */
export function diffBoardTasks(beforeTree, afterTree) {
  const before = beforeTree?.tasks ?? {}
  const after = afterTree?.tasks ?? {}
  const ids = new Set([...Object.keys(before), ...Object.keys(after)])
  const changed = []
  for (const id of ids) {
    if (JSON.stringify(before[id] ?? null) !== JSON.stringify(after[id] ?? null)) changed.push(id)
  }
  return changed
}

/**
 * 核验树上的叶子卡声明。
 * env: { cwd, deliverableRoots, ignoredRoots, maxHashFileBytes, delivered, recovered, inspectFile }
 *   recovered=false 表示重启/重载后 delivered 只是本进程增量（见 §3.3），判不了的 done 卡进 unverifiableDone。
 * 返回 { enabled, declaredDone, verifiedDone, unverifiedDone, unverifiableDone, backedActive, blocked, paused }。
 * enabled=false（deliverableRoots 为空或 boardVerification 关闭）时只统计 blocked/paused 与展示，不判 done。
 */
export function verifyBoard(tree, env) {
  const result = { enabled: false, declaredDone: [], verifiedDone: [], unverifiedDone: [], unverifiableDone: [], backedActive: [], blocked: [], paused: [] }
  if (!tree) return result
  const rootsConfigured = Array.isArray(env.deliverableRoots) && env.deliverableRoots.length > 0
  result.enabled = Boolean(env.enabled) && rootsConfigured
  const delivered = env.delivered ?? {}
  const inspect = env.inspectFile ?? inspectFileForProgress
  const maxBytes = env.maxHashFileBytes
  for (const task of leafTasks(tree)) {
    if (task.status === 'blocked') result.blocked.push({ id: task.id, title: task.title, note: task.note })
    if (task.status === 'paused') result.paused.push({ id: task.id, title: task.title, note: task.note })
    // 正常路径由 foldBoard 预先解析到 task.targets；直接传入未折镜的原始任务时按同一规则解析 details
    const targets = Array.isArray(task.targets) ? task.targets : parseTargets(task.details, 8)
    if (!result.enabled || targets.length === 0) continue
    const states = targets.map(target => checkTarget(target, env, delivered, inspect, maxBytes))
    if (task.status === 'done') {
      result.declaredDone.push(task.id)
      // 多目标卡：先取非「重启后无法核验」的失败，避免首个目标恰是 unverified-after-restart 时掩盖真实的缺失/未归属失败
      const bad = states.find(s => !s.ok && s.reason !== 'unverified-after-restart') ?? states.find(s => !s.ok)
      if (!bad) result.verifiedDone.push(task.id)
      else if (bad.reason === 'unverified-after-restart') result.unverifiableDone.push({ id: task.id, title: task.title, target: bad.target, reason: bad.reason })
      else result.unverifiedDone.push({ id: task.id, title: task.title, target: bad.target, reason: bad.reason })
    } else if (task.status === 'active' && states.some(s => s.ok)) {
      result.backedActive.push(task.id)
    }
  }
  return result
}

/** 单个目标：先过交付根与忽略规则，再用固定契约的 inspect 读指纹，最后比对是否属于已确认的有效交付。 */
function checkTarget(target, env, delivered, inspect, maxBytes) {
  const resolved = resolveDeliverableTarget(target, { cwd: env.cwd, deliverableRoots: env.deliverableRoots, ignoredRoots: env.ignoredRoots })
  if (!resolved.ok) return { target, ok: false, reason: resolved.code ?? 'outside-roots' }
  const info = inspect(resolved.normalized, maxBytes)
  if (info?.kind === 'missing') return { target, ok: false, reason: 'missing' }
  if (info?.kind === 'large') return { target, ok: false, reason: 'too-large' }
  if (info?.kind === 'error') return { target, ok: false, reason: 'unreadable' }
  if (info?.kind !== 'file') return { target, ok: false, reason: 'not-a-file' }
  if (info.hash === EMPTY_HASH) return { target, ok: false, reason: 'empty' }
  const known = delivered[pathKey(resolved.normalized)]
  if (Array.isArray(known) && known.includes(info.hash)) return { target, ok: true, reason: null, hash: info.hash }
  if (env.recovered === false) return { target, ok: false, reason: 'unverified-after-restart' }
  return { target, ok: false, reason: 'not-attributable' }
}
