/**
 * 看板纯函数单测：解析绑定、折叠 Timeline 记录、核验叶子卡与原因码。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  parseTargets, emptyBoard, foldBoard, activeTreeOf, leafTasks, diffBoardTasks, verifyBoard,
} from '../lib/board.js'
import { inspectFileForProgress, pathKey, EMPTY_HASH } from '../lib/delivery.js'

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-escape-board-test-'))
fs.writeFileSync(path.join(DIR, 'a.txt'), 'alpha')
fs.mkdirSync(path.join(DIR, 'docs'), { recursive: true })
fs.writeFileSync(path.join(DIR, 'docs', 'b.txt'), 'beta')
fs.writeFileSync(path.join(DIR, 'blank.txt'), '  \n\t ')

const HASH_A = inspectFileForProgress(path.join(DIR, 'a.txt'), 1048576).hash
const HASH_B = inspectFileForProgress(path.join(DIR, 'docs', 'b.txt'), 1048576).hash

function task(id, over = {}) {
  return { id, parent: null, title: id, status: 'pending', done: [0, 1], note: '', details: '', ...over }
}
function tree(id, tasks, over = {}) {
  return { id, title: id, tasks, ...over }
}
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const v of Object.values(value)) deepFreeze(v)
  }
  return value
}

test('parseTargets：只认首部连续 target 行，去重并受上限约束', () => {
  assert.deepEqual(parseTargets('target: src/a.js\ntarget: src/b.js\n说明'), ['src/a.js', 'src/b.js'])
  assert.deepEqual(parseTargets('\n\ntarget: a.txt\n\ntarget: b.txt\n'), ['a.txt'])
  assert.deepEqual(parseTargets('target: a.txt\ntarget: a.txt\nTARGET : b.txt'), ['a.txt', 'b.txt'])
  assert.deepEqual(parseTargets('target: a\ntarget: b\ntarget: c', 2), ['a', 'b'])
  assert.deepEqual(parseTargets('说明\ntarget: a.txt'), [])
  assert.deepEqual(parseTargets(''), [])
  assert.deepEqual(parseTargets(null), [])
  assert.deepEqual(parseTargets('target:   '), [])
})

test('emptyBoard 与 leafTasks：组卡不计入，retired 与自指 parent 处理', () => {
  assert.deepEqual(emptyBoard(), { trees: {}, activeTreeId: null, pendingImport: null })
  const t = tree('t1', [
    task('g', { parent: null }),
    task('c1', { parent: 'g' }),
    task('c2', { parent: 'g', status: 'retired' }),
    task('self', { parent: 'self' }),
  ])
  assert.deepEqual(leafTasks(t).map(x => x.id), ['c1', 'self'])
  assert.deepEqual(leafTasks(null), [])
})

test('foldBoard：tree 整树替换并激活；select 仅切换已存在的树', () => {
  const b0 = emptyBoard()
  const rec = { tree: tree('t1', [task('a', { details: 'target: a.txt' }), task('b')]) }
  const b1 = foldBoard('plugin:timeline/tree', rec, b0, 5, 8)
  assert.equal(b0.trees.t1, undefined)
  assert.equal(b1.activeTreeId, 't1')
  assert.equal(b1.trees.t1.updatedSeq, 5)
  assert.deepEqual(b1.trees.t1.tasks.a.targets, ['a.txt'])
  assert.deepEqual(b1.trees.t1.tasks.b.targets, [])
  assert.equal(b1.trees.t1.tasks.a.parent, null)
  // 同 id 整树替换
  const b2 = foldBoard('plugin:timeline/tree', { tree: tree('t1', [task('a', { status: 'done', done: [1, 1], note: 'ok' })]) }, b1, 9, 8)
  assert.equal(b2.activeTreeId, 't1')
  assert.equal(b2.trees.t1.updatedSeq, 9)
  assert.equal(b2.trees.t1.tasks.b, undefined)
  assert.equal(b2.trees.t1.tasks.a.status, 'done')
  // select：已存在则切换，未知名原样返回
  const b3 = foldBoard('plugin:timeline/tree', { tree: tree('t2', [task('x')]) }, b2, 3, 8)
  assert.equal(b3.activeTreeId, 't2')
  const b4 = foldBoard('plugin:timeline/select', { treeId: 't1' }, b3, 4, 8)
  assert.equal(b4.activeTreeId, 't1')
  assert.equal(b4.trees.t1, b3.trees.t1)
  assert.equal(foldBoard('plugin:timeline/select', { treeId: 'nope' }, b3, 4, 8), b3)
})

test('foldBoard：import / import-ready 生命周期，导入同 id 不覆盖现有镜像', () => {
  const b0 = emptyBoard()
  const imported = { tree: tree('i1', [task('k', { title: '导入标题', details: 'target: a.txt' })]), callId: 'c1' }
  // prepared：暂存 pendingImport，不建树
  const b1 = foldBoard('plugin:timeline/import', { ...imported, prepared: true }, b0, 1, 8)
  assert.equal(b1.trees.i1, undefined)
  assert.equal(b1.pendingImport.callId, 'c1')
  assert.match(b1.pendingImport.tree.id, /i1/)
  // callId 不匹配：不变
  assert.equal(foldBoard('plugin:timeline/import-ready', { callId: 'other' }, b1, 2, 8), b1)
  // 匹配：生效并清空 pendingImport
  const b2 = foldBoard('plugin:timeline/import-ready', { callId: 'c1' }, b1, 2, 8)
  assert.equal(b2.pendingImport, null)
  assert.equal(b2.activeTreeId, 'i1')
  assert.equal(b2.trees.i1.tasks.k.title, '导入标题')
  assert.equal(b1.trees.i1, undefined)
  // 非 prepared 的 import 直接生效
  const b3 = foldBoard('plugin:timeline/import', { tree: tree('i2', [task('z')]), callId: 'c2' }, b2, 3, 8)
  assert.equal(b3.activeTreeId, 'i2')
  // 同 id 已存在：不覆盖现有镜像树（列表语义差异说明见 §4.2），仍激活该树
  const existing = b3.trees.i2
  const b4 = foldBoard('plugin:timeline/import', { tree: tree('i2', [task('zzz', { title: '覆盖' })]), callId: 'c3' }, b3, 4, 8)
  assert.equal(b4.trees.i2, existing)
  assert.equal(b4.activeTreeId, 'i2')
  // import-ready 同样不覆盖同 id
  const p1 = foldBoard('plugin:timeline/import', { tree: tree('i2', [task('new')]), callId: 'c4', prepared: true }, b4, 5, 8)
  const p2 = foldBoard('plugin:timeline/import-ready', { callId: 'c4' }, p1, 6, 8)
  assert.equal(p2.trees.i2, existing)
  assert.equal(p2.pendingImport, null)
  // 非对象/数组载荷原样返回
  for (const bad of [null, undefined, [], ['x'], 'str', 42]) {
    assert.equal(foldBoard('plugin:timeline/tree', bad, b0, 1, 8), b0)
    assert.equal(foldBoard('plugin:timeline/import', bad, b0, 1, 8), b0)
    assert.equal(foldBoard('plugin:timeline/import-ready', bad, p1, 1, 8), p1)
  }
  assert.equal(foldBoard('plugin:timeline/tree', { tree: { id: 'x', tasks: 'not-array' } }, b0, 1, 8), b0)
  assert.equal(foldBoard('plugin:timeline/unknown', { tree: tree('q', []) }, b0, 1, 8), b0)
  assert.equal(foldBoard('plugin:timeline/tree', { tree: tree('ok', [task('v', { status: 'bogus' })]) }, b0, 1, 8).trees.ok.tasks.v, undefined)
})

test('foldBoard：remove 删除活动树按显示顺序回退（先后继，再最后一个）', () => {
  let b = emptyBoard()
  b = foldBoard('plugin:timeline/tree', { tree: tree('t1', []) }, b, 1, 8)
  b = foldBoard('plugin:timeline/tree', { tree: tree('t2', []) }, b, 2, 8)
  b = foldBoard('plugin:timeline/tree', { tree: tree('t3', []) }, b, 3, 8)
  b = foldBoard('plugin:timeline/select', { treeId: 't2' }, b, 4, 8)
  // 删非活动树：active 不变
  const keep = foldBoard('plugin:timeline/remove', { treeId: 't1' }, b, 5, 8)
  assert.equal(keep.activeTreeId, 't2')
  assert.equal(keep.trees.t1, undefined)
  // 删活动 t2：后继 t3
  const next = foldBoard('plugin:timeline/remove', { treeId: 't2' }, b, 5, 8)
  assert.equal(next.activeTreeId, 't3')
  assert.deepEqual(Object.keys(next.trees), ['t1', 't3'])
  // 删活动 t3（最后一个）：回退到最后一个剩余 t2
  const end = foldBoard('plugin:timeline/remove', { treeId: 't3' }, b, 5, 8)
  assert.equal(end.activeTreeId, 't2')
  // 删不存在的树原样返回
  assert.equal(foldBoard('plugin:timeline/remove', { treeId: 'zz' }, b, 5, 8), b)
  // 只剩一棵时删掉：active 置 null
  const only = foldBoard('plugin:timeline/remove', { treeId: 't2' }, foldBoard('plugin:timeline/remove', { treeId: 't1' }, keep, 6, 8), 7, 8)
  // keep 已删 t1，剩 t2,t3；上面先删 t2 剩 t3，active 由 t2→t3
  assert.equal(only.activeTreeId, 't3')
  const none = foldBoard('plugin:timeline/remove', { treeId: 't3' }, only, 8, 8)
  assert.equal(none.activeTreeId, null)
  assert.deepEqual(none.trees, {})
})

test('activeTreeOf：优先活动树，其次 updatedSeq 最大者，空返回 null', () => {
  assert.equal(activeTreeOf(null), null)
  assert.equal(activeTreeOf(emptyBoard()), null)
  let b = emptyBoard()
  b = foldBoard('plugin:timeline/tree', { tree: tree('t1', []) }, b, 10, 8)
  b = foldBoard('plugin:timeline/tree', { tree: tree('t2', []) }, b, 5, 8)
  assert.equal(activeTreeOf(b).id, 't2')
  // 手工构造 activeTreeId 失效：回退到 updatedSeq 最大
  const stale = { ...b, activeTreeId: 'missing' }
  assert.equal(activeTreeOf(stale).id, 't1')
})

test('diffBoardTasks：只报镜像字段变化的卡片 id，新增与删除都算变化', () => {
  // 入参为镜像树（tasks 是 id -> 镜像任务 的对象），与 reduce 中 prevBoard/nextBoard 同形
  const before = foldBoard('plugin:timeline/tree', { tree: tree('t', [task('a', { status: 'active' }), task('b')]) }, emptyBoard(), 1, 8).trees.t
  const after = foldBoard('plugin:timeline/tree', { tree: tree('t', [task('a', { status: 'done', done: [1, 1], note: 'x' }), task('c', { details: 'target: a.txt' })]) }, emptyBoard(), 2, 8).trees.t
  const changed = diffBoardTasks(before, after).sort()
  assert.deepEqual(changed, ['a', 'b', 'c'])
  assert.deepEqual(diffBoardTasks(before, before), [])
  // details 原文不进镜像；只改 details 非 target 文本不影响镜像
  const mirroredBefore = foldBoard('plugin:timeline/tree', { tree: tree('t', [task('a', { details: 'target: x' })]) }, emptyBoard(), 1, 8).trees.t
  const mirroredAfter = foldBoard('plugin:timeline/tree', { tree: tree('t', [task('a', { details: 'target: x\n改说明' })]) }, emptyBoard(), 2, 8).trees.t
  assert.deepEqual(diffBoardTasks(mirroredBefore, mirroredAfter), [])
  // target 文本变化（同一路径）仍算变化
  const mirroredTargetChanged = foldBoard('plugin:timeline/tree', { tree: tree('t', [task('a', { details: 'target: y' })]) }, emptyBoard(), 3, 8).trees.t
  assert.deepEqual(diffBoardTasks(mirroredBefore, mirroredTargetChanged), ['a'])
})

function env(over = {}) {
  return {
    enabled: true, cwd: DIR, deliverableRoots: [DIR], ignoredRoots: [], maxHashFileBytes: 1048576,
    delivered: { [pathKey(path.join(DIR, 'a.txt'))]: [HASH_A] }, recovered: true, ...over,
  }
}
function stateOf(targets, envObj = env()) {
  const t = tree('t', [task('k', { status: 'done', done: [1, 1], details: targets.map(x => 'target: ' + x).join('\n') })])
  return verifyBoard(t, envObj).unverifiedDone[0] ?? null
}

test('verifyBoard：配置关闭或 deliverableRoots 为空时不核验，只收集 blocked/paused', () => {
  const t = tree('t', [task('k', { status: 'done', details: 'target: a.txt' }), task('b', { status: 'blocked', note: '等用户' })])
  const off = verifyBoard(t, env({ enabled: false }))
  assert.equal(off.enabled, false)
  assert.deepEqual(off.declaredDone, [])
  assert.deepEqual(off.blocked, [{ id: 'b', title: 'b', note: '等用户' }])
  const noRoots = verifyBoard(t, env({ deliverableRoots: [] }))
  assert.equal(noRoots.enabled, false)
  assert.deepEqual(noRoots.declaredDone, [])
  assert.equal(verifyBoard(null, env()).enabled, false)
})

test('verifyBoard：done 卡各原因码分支', () => {
  // 已交付：哈希命中 delivered
  const okTree = tree('t', [task('k', { status: 'done', details: 'target: a.txt' })])
  const ok = verifyBoard(okTree, env())
  assert.deepEqual(ok.declaredDone, ['k'])
  assert.deepEqual(ok.verifiedDone, ['k'])
  assert.deepEqual(ok.unverifiedDone, [])
  assert.equal(stateOf(['missing.txt']).reason, 'missing')
  assert.equal(stateOf(['blank.txt']).reason, 'empty')
  assert.equal(stateOf(['docs/b.txt']).reason, 'not-attributable')
  assert.equal(stateOf(['../outside.txt']).reason, 'outside-roots')
  assert.equal(stateOf(['_sandbox/x.md']).reason, 'ignored')
  assert.equal(stateOf(['docs']).reason, 'not-a-file')
  // 超限：maxHashFileBytes 更小时已交付内容也判 too-large
  assert.equal(stateOf(['a.txt']), null)
  assert.equal(stateOf(['a.txt'], env({ maxHashFileBytes: 2 })).reason, 'too-large')
  // 自定义 inspectFile 返回 error → unreadable
  assert.equal(stateOf(['a.txt'], env({ inspectFile: () => ({ kind: 'error', message: 'EACCES' }) })).reason, 'unreadable')
  // not-attributable 与 recovered=false 的区分
  const afterRestart = verifyBoard(okTree, env({ recovered: false, delivered: {} }))
  assert.deepEqual(afterRestart.unverifiedDone, [])
  assert.deepEqual(afterRestart.unverifiableDone.map(x => [x.id, x.reason]), [['k', 'unverified-after-restart']])
  // recovered=false 但 delivered 命中的仍算已交付
  assert.deepEqual(verifyBoard(okTree, env({ recovered: false })).verifiedDone, ['k'])
})

test('verifyBoard：多目标卡任一失败即 unverifiedDone；先取非重启类失败', () => {
  // recovered=false 且 delivered 为空：a.txt 只能判 not-attributable，missing.txt 判 missing；两序都应归 unverifiedDone 且取非重启类失败
  const a = 'a.txt', m = 'missing.txt'
  const order1 = verifyBoard(tree('t', [task('k', { status: 'done', details: 'target: ' + a + '\ntarget: ' + m }) ]), env({ recovered: false, delivered: {} }))
  assert.equal(order1.unverifiedDone.length, 1)
  assert.equal(order1.unverifiableDone.length, 0)
  assert.equal(order1.unverifiedDone[0].reason, 'missing')
  const order2 = verifyBoard(tree('t', [task('k', { status: 'done', details: 'target: ' + m + '\ntarget: ' + a }) ]), env({ recovered: false, delivered: {} }))
  assert.equal(order2.unverifiedDone.length, 1)
  assert.equal(order2.unverifiedDone[0].reason, 'missing')
  // 全部目标都只是重启后无法核验 → unverifiableDone
  const onlyRestart = verifyBoard(tree('t', [task('k', { status: 'done', details: 'target: docs/b.txt' })]), env({ recovered: false, delivered: {} }))
  assert.deepEqual(onlyRestart.unverifiedDone, [])
  assert.equal(onlyRestart.unverifiableDone.length, 1)
  // 多目标全通过才 verifiedDone
  const both = verifyBoard(tree('t', [task('k', { status: 'done', details: 'target: a.txt\ntarget: docs/b.txt' })]), env({ delivered: { [pathKey(path.join(DIR, 'a.txt'))]: [HASH_A], [pathKey(path.join(DIR, 'docs', 'b.txt'))]: [HASH_B] } }))
  assert.deepEqual(both.verifiedDone, ['k'])
})

test('verifyBoard：active 卡有任一目标已交付即 backedActive；blocked/paused 收集叶子卡', () => {
  const t = tree('t', [
    task('a', { status: 'active', details: 'target: a.txt' }),
    task('n', { status: 'active', details: 'target: missing.txt' }),
    task('p', { status: 'paused', note: '等待数据' }),
    task('b', { status: 'blocked', note: '需要选择' }),
    task('show', { status: 'active' }),
    task('g', { parent: null }),
    task('c', { parent: 'g', status: 'active', details: 'target: a.txt' }),
  ])
  const r = verifyBoard(t, env())
  assert.deepEqual(r.backedActive, ['a', 'c'])
  assert.deepEqual(r.paused.map(x => x.id), ['p'])
  assert.deepEqual(r.blocked.map(x => x.id), ['b'])
  assert.deepEqual(r.declaredDone, [])
  assert.deepEqual(r.unverifiedDone, [])
})

test('纯函数不修改入参（深冻结入参）', () => {
  const rec = deepFreeze({ tree: tree('t', [task('a', { details: 'target: a.txt' }), task('b')]) })
  const b0 = emptyBoard()
  const b1 = foldBoard('plugin:timeline/tree', rec, b0, 5, 8)
  deepFreeze(b1)
  const b2 = foldBoard('plugin:timeline/tree', { tree: tree('t', [task('a', { status: 'done', details: 'target: a.txt' })]) }, b1, 6, 8)
  const d = deepFreeze({ [pathKey(path.join(DIR, 'a.txt'))]: [HASH_A] })
  const e = deepFreeze(env({ delivered: d }))
  const r = verifyBoard(deepFreeze(b2.trees.t), e)
  assert.deepEqual(r.verifiedDone, ['a'])
  assert.equal(EMPTY_HASH.length, 64)
})
