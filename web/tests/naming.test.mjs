import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { build } from 'rolldown'

async function load(name) {
  const result = await build({
    input: fileURLToPath(new URL(`../src/${name}.ts`, import.meta.url)),
    write: false, platform: 'node', output: { format: 'esm' },
  })
  const js = result.output.find(item => item.type === 'chunk').code
  return import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`)
}
const { emptySession, blankGroup, namingType, stage, fieldError, beijingDay, filename, mediaSource, previousProductId,
  supportedMedia, buildPlan, validatePlan, inspect, checkSummary, remember, restore, relink, storageKey, collectFiles } = await load('naming')
const { exportApproved, PartialExportError, reconnectFailures } = await load('namingExport')
const { prepareRename, prepareUndo } = await load('namingRename')
const { listMedia, folderItems, selectedMedia, droppedMedia } = await load('namingFolders')
const { BUILTIN_RULE, buildFilenameSegments, naturalSortSources, sanitizeFieldInput } = await load('namingRules')
const { blockTone } = await load('naming/tokenTone')

test('preview tones preserve semantic slots and distinguish custom fields by rule order', () => {
  const { blocks } = BUILTIN_RULE
  assert.deepEqual(blocks.map(b => blockTone(b, blocks)), ['biz', 'item', 'biz', 'user', 'date', 'seq', 'user'])
  assert.equal(blockTone({ kind: 'original', id: 'raw', joiner: '' }, blocks), 'user')
  const fields = ['a', 'b', 'c', 'd', 'e', 'f'].map(id => ({ id, kind: 'field', joiner: '_', label: '字段', charset: 'alnum' }))
  const custom = [blocks[0], ...fields, blocks[4]]
  const colors = fields.map(b => blockTone({ ...b }, custom))
  assert.equal(new Set(colors.slice(0, 5)).size, 5)
  assert.equal(colors[0], colors[5])
  const mixed = [fields[0], blocks[1], fields[1], blocks[6], fields[2]]
  assert.equal(new Set(mixed.map(b => blockTone(b, mixed))).size, 5)
})
const day = '20261215'
const product = '洁柔抽纸'
const productId = '100221822321'
const second = '立白大师洗衣粉'
const secondId = '100215481299'
const file = (name, bytes = 'original') => new File([bytes], name, { lastModified: 98765 })
const group = (name = product, id = productId, files = [file('one.mp4')]) =>
  ({ product: name, creator: 'lh', id, date: day, sources: files.map(mediaSource) })
const queue = (...groups) => ({ ...emptySession(), type: namingType, groups, draft: blankGroup('lh') })
const review = session => inspect(session, () => {})

test('exact original format, arbitrary-length IDs, numbering, original extension and case', () => {
  assert.equal(filename(group(), 15, '.mp4'), '信息流-初心-洁柔抽纸-福利价-AN-lh-20261215-15+100221822321.mp4')
  const files = Array.from({ length: 120 }, (_, i) => file(`part.${i}.MOV`))
  const [a, b, again] = buildPlan([group(product, productId, files), group(second, secondId), group()])
  assert.match(a[0].name, /-01\+100221822321\.MOV$/)
  assert.match(a[99].name, /-100\+/)
  assert.match(b[0].name, /-01\+100215481299\.mp4$/)
  assert.match(again[0].name, /-121\+/)
  const id = '00098765432100123456789'
  assert.equal(filename(group(second, id), 1, '.JpG'), `信息流-初心-立白大师洗衣粉-福利价-AN-lh-20261215-01+${id}.JpG`)
  for (const path of ['noextension', '.jpg', 'x.mp4.exe', 'x.', 'x.pdf']) assert.equal(supportedMedia(path), false)
})

test('Beijing midnight, leap day, 31-day months and edits preserve the staged date', () => {
  for (const [at, expected] of [['2026-12-31T15:59:59Z','20261231'], ['2026-12-31T16:00:00Z','20270101'],
    ['2028-02-28T16:00:00Z','20280229'], ['2026-02-28T16:00:00Z','20260301']]) {
    assert.equal(beijingDay(Date.parse(at)), expected)
  }
  const first = stage({ ...queue(), draft: group() }, day)
  assert.equal(first.draft.creator, 'lh')
  assert.equal(first.draft.product, '')
  // A new draft with no date uses today's Beijing date. A filled date is now an explicit override.
  const next = stage({ ...first, draft: { ...group(second, secondId), date: '' } }, '20261216')
  const edited = stage({ ...next, editing: 0, draft: group('新名称', productId) }, '20261217')
  assert.deepEqual(edited.groups.map(g => g.date), [day, '20261216'])
  assert.equal(edited.groups[0].product, '新名称')
})

test('missing or invalid fields and impossible Windows filenames cannot pass', async () => {
  for (const fields of [{product:' a'}, {creator:' '}, {creator:'a/b'}, {product:'ab\u200bc'},
    {id:'1.234'}, {id:'123 '}, {product:'a  b'}, {product:'x?*'}]) {
    assert.ok(fieldError({ ...group(), ...fields }))
  }
  for (const changes of [{date:'20260229'}, {product:'商'.repeat(90)}, {sources:[]},
    {sources:[mediaSource(file('empty.mp4',''))]}, {sources:[mediaSource(file('bad.exe'))]}]) {
    assert.equal((await review(queue({ ...group(), ...changes }))).approval, null)
  }
  assert.equal((await review(queue())).approval, null)
})

test('only literal Han characters, ASCII letters and digits are allowed, and IDs are ASCII digits only', async () => {
  for (const char of [' ', '\t', '\n', '\r', '\u00a0', '\u3000', '\u202f', '\u200b', '\u200d', '\u2060',
    '\ufeff', '\ufe0f', '\u202e', '\u3164', '·', '•', '・', '，', '。', '.', ',', '—', '-', '_', '+', '＋', '－',
    '（', ')', '【', '】', '\u0301', '/', '\\', ':', '９', 'Ａ', '✋']) {
    for (const key of ['product','creator','id']) {
      const g = { ...group(), [key]: '1' + char + '2' }
      assert.match(fieldError(g), /第 2 位/, JSON.stringify([key, char]))
      assert.throws(()=> stage({ ...queue(), draft:g }, day), /第 2 位/)
      assert.ok(validatePlan(queue(g)).length)
    }
  }
  assert.match(fieldError(group('洁柔 抽纸')), /第 3 位的空格/)
  assert.match(fieldError(group('洁柔·抽纸')), /第 3 位的间隔号「·」/)
  assert.match(fieldError(group('洁柔\u200b抽纸')), /零宽空格/)
  assert.match(fieldError(group('𠮷·抽纸')), /第 2 位/)
  for (const id of ['１２３', '١٢٣', '01a', '1E2', '一二三', '1.0']) assert.match(fieldError(group(product, id)), /商品 ID/)
  const q = queue({ ...group('洁柔A4纸','00123456',[file('旧 文件·名-v2.MOV')]),creator:'Lh小李2' })
  assert.equal((await review(q)).approval.rows[0].name,'信息流-初心-洁柔A4纸-福利价-AN-Lh小李2-20261215-01+00123456.MOV')
})

test('restored invalid inputs report every affected field and block export even if generated names match the fields', async () => {
  const q = queue({ ...group('洁·柔 纸', '1６3'), creator:'l\u200bh' })
  const { approval,issues } = await review(q)
  assert.equal(approval,null)
  assert.equal(issues.length,3)
  assert.match(issues[0].message,/第 2 位的间隔号「·」.*第 4 位的空格/)
  assert.match(issues[1].message,/创作者.*零宽空格/)
  assert.match(issues[2].message,/商品 ID.*第 2 位.*６/)
  let opened = false
  await assert.rejects(exportApproved(q,{ session:q,rows:buildPlan(q.groups).flat() },()=>{},async()=>{opened=true}),/重新检查/)
  assert.equal(opened,false)
})

test('the final name is checked literally, including fixed tokens, separators, date, padding and case of the source suffix', () => {
  const q = queue(group())
  for (const [token,replacement] of [['信息流','信息'],['初心','初 心'],['-','－'],['福利价','福利价·'],['AN','an'],
    ['lh','lH'],[day,'20261216'],['-01+','-1+'],['+','＋'],[productId,'001'],['.mp4','.MP4'],['.mp4','.mp4 ']]) {
    const plan = buildPlan(q.groups)
    plan[0][0].name = plan[0][0].name.replace(token,replacement)
    assert.match(validatePlan(q,plan)[0].message,/序号 01 的文件名第 \d+ 位/)
  }
  assert.ok(validatePlan(queue(group('纸Ab'),group('纸AB'))).some(e=>e.kind==='product'))
})

test('checker detects changes in IDs, product associations, creator, sequence, order and naming format', () => {
  for (const bad of [group(second, productId), group(product, secondId)]) {
    const conflicts = validatePlan(queue(group(),bad,group()))
    assert.deepEqual(conflicts.map(i=>i.group),[0,1,2])
    assert.ok(conflicts.every(i=>i.kind==='product' && i.sequence===undefined))
  }
  assert.equal(validatePlan(queue(group(),{ ...group(), creator:'xy' }))[0].group, 1)
  const q = queue(group(product, productId, [file('1.mp4'),file('2.mp4')]))
  const plan = buildPlan(q.groups)
  assert.deepEqual(validatePlan(q, plan), [])
  plan[0][1].name = plan[0][0].name
  assert.equal(validatePlan(q, plan).length, 2)
  assert.ok(validatePlan(q,[buildPlan(q.groups)[0].reverse()]).length)
  for (const value of ['-03+', '-1+', '-01-', '-01 +']) {
    const rows = buildPlan(q.groups)
    rows[0][0].name = rows[0][0].name.replace('-01+', value)
    assert.ok(validatePlan(q, rows).length)
  }
})

test('a stale source or an unsaved change blocks approval and even opening a destination picker', async () => {
  const q = queue(group())
  const { approval } = await review(q)
  assert.ok(approval)
  const pending = { ...q, draft: group() }
  assert.equal((await review(pending)).approval, null)
  let opened = 0
  const pick = () => { ++opened; throw Error() }
  for (const previous of [null, approval]) {
    await assert.rejects(exportApproved(pending, previous, () => {}, pick), /检查/)
  }
  q.groups[0].product = second
  await assert.rejects(exportApproved(q, approval, () => {}, pick), /检查/)
  assert.equal(opened, 0)
  const unreadable = queue(group())
  unreadable.groups[0].sources[0].file.slice = () => { throw new Error('missing') }
  const result = await review(unreadable)
  assert.match(result.issues[0].message, /无法读取/)
  assert.equal(result.approval, null)
})

test('account creator fills only empty drafts and keeps manual overrides scoped to the account', () => {
  const entries = new Map()
  globalThis.sessionStorage = { setItem:(k,v) => entries.set(k,v), getItem:k => entries.get(k), removeItem:k => entries.delete(k) }
  try {
    assert.equal(emptySession('zs').draft.creator, 'zs')
    assert.equal(restore('zs').draft.creator, 'zs')
    const legacy = { ...queue(group()), draft: { ...blankGroup(), product } }
    assert.ok(remember(legacy, 'zs'))
    assert.deepEqual(restore('zs').draft, { ...legacy.draft, creator: 'zs' })
    assert.equal(restore('zs').groups[0].creator, 'lh')
    const manual = { ...legacy, draft: { ...group(), creator: 'ww' } }
    assert.ok(remember(manual, 'zs'))
    assert.equal(restore('zs').draft.creator, 'ww')
    assert.equal(stage(manual, day, 'zs').draft.creator, 'ww')
    assert.equal(restore('other').draft.creator, 'other')
    entries.set(storageKey + ':zs', '{')
    assert.deepEqual(restore('zs'), emptySession('zs'))
    assert.ok(remember(emptySession('zs'), 'zs'))
    assert.equal(entries.size, 0)
  } finally { delete globalThis.sessionStorage }
})

test('refresh stores metadata only, rejects changed files and restores original order, never approval', async () => {
  const entries = new Map()
  globalThis.sessionStorage = { setItem:(k,v) => entries.set(k,v), getItem:k => entries.get(k), removeItem:k => entries.delete(k) }
  try {
    const files = [file('first.mov'), file('second.MP4', 'distinct')]
    const q = queue(group(product, productId, files))
    q.groups[0].sources[0].origin = { handle: { name: 'first.mov' }, root: { name: 'test' } }
    assert.ok(remember(q, 'alice'))
    assert.equal(restore('alice').groups.length, 1)
    assert.deepEqual(restore('bob'), emptySession('bob'))
    assert.ok(remember(emptySession(), 'alice'))
    assert.ok(remember(q))
    assert.doesNotMatch(entries.get(storageKey), /"file"|"origin"|original|approval/)
    const restored = restore()
    assert.equal((await review(restored)).approval, null)
    assert.equal((await review(await relink(restored, [files[1], file('first.mov','changed')]))).approval, null)
    const ordered = (await review(await relink(restored, files.slice().reverse()))).approval.rows
    assert.deepEqual(ordered.map(r=>r.source.file), files)
    const twin = restored.groups[0].sources[0]
    restored.groups[0].sources = [{ ...twin, path:'a/first.mov' },{ ...twin, path:'b/first.mov' }]
    assert.equal((await review(await relink(restored,files))).approval, null)
    assert.ok(remember(emptySession()))
    assert.equal(entries.size,0)
    entries.set(storageKey, '{"groups":null}')
    assert.deepEqual(restore(),emptySession())
  } finally { delete globalThis.sessionStorage }
})

function folderStore() {
  const folders = new Map()
  const absent = () => { throw new DOMException('missing','NotFoundError') }
  return { folders, async getDirectoryHandle(name, options) {
    if (folders.has(name)) return folders.get(name)
    if (!options?.create) absent()
    const files = new Map()
    const folder = { name, files, async getFileHandle(path, opts) {
      if (!opts?.create && !files.has(path)) absent()
      if (!files.has(path)) files.set(path, Buffer.alloc(0))
      return { async createWritable() {
        let data
        return {
          async write(blob) { data = Buffer.from(await blob.arrayBuffer()) },
          async close() { files.set(path, data) },
          async abort() {},
        }
      }, async getFile() { return { size: files.get(path).length } } }
    }}
    folders.set(name,folder)
    return folder
  }}
}
test('single flat directory, identical binary hashes, original extension, no overwriting previous exports', async () => {
  const data = [randomBytes(128 * 1024),randomBytes(255),randomBytes(101)]
  const q = queue(group(product, productId, [file('v.MOV',data[0]),file('v.mp4',data[1])]),
    group(second,secondId,[file('a.JPEG',data[2])]))
  const { approval } = await review(q)
  const parent = folderStore()
  const updates = []
  const folder = await exportApproved(q,approval,n=>updates.push(n),async()=>parent)
  assert.deepEqual(updates,[1,2,3])
  const files = parent.folders.get(folder).files
  assert.deepEqual([...files.keys()], [
    '信息流-初心-洁柔抽纸-福利价-AN-lh-20261215-01+100221822321.MOV',
    '信息流-初心-洁柔抽纸-福利价-AN-lh-20261215-02+100221822321.mp4',
    '信息流-初心-立白大师洗衣粉-福利价-AN-lh-20261215-01+100215481299.JPEG',
  ])
  const hash = bytes=>createHash('sha256').update(bytes).digest('hex')
  assert.deepEqual([...files.values()].map(hash),data.map(hash))
  assert.notEqual(await exportApproved(q,approval,()=>{},async()=>parent),folder)
  assert.equal(parent.folders.size,2)
})

test('unwritable target fails safely and reports the number already exported', async () => {
  const q = queue(group())
  const { approval } = await review(q)
  const pick = async () => ({async getDirectoryHandle(name, opts) {
    if (!opts) throw new DOMException('missing','NotFoundError')
    return { name, getFileHandle() { throw new DOMException('denied','NotAllowedError') } }
  }})
  await assert.rejects(exportApproved(q, approval, ()=>{}, pick), /已导出 0 个文件/)
})

test('only identical bytes are skipped, including renamed copies across groups', async () => {
  const reference = Buffer.alloc(8 * 1024 * 1024 + 1, 7)
  const variants = [0, 4 * 1024 * 1024, reference.length - 1].map(position => {
    const copy = Buffer.from(reference)
    copy[position]++
    return file('same.mov', copy)
  })
  const original = file('same.mov', reference)
  const clone = file('renamed.mp4', reference)
  const batch = await collectFiles(queue(), [original, clone, ...variants], () => {})
  assert.equal(batch.duplicates.length, 1)
  assert.deepEqual(batch.added.map(src => src.file), [original, ...variants])
  const first = { ...group(), sources: batch.added }
  const q = queue(first)
  assert.equal((await collectFiles(q, [clone], () => {})).added.length, 0)
  assert.equal((await collectFiles({ ...q, editing: 0, draft: group() }, [clone], () => {})).added.length, 1)
  const report = await review({ ...q, skippedDuplicates: 1 })
  assert.ok(report.approval)
  assert.equal(report.skipped, 1)
  assert.equal(report.duplicates, 0)
  assert.equal(report.readable, 4)
  assert.deepEqual(report.approval.rows.map(r => r.sequence), [1, 2, 3, 4])
})

test('report counts products, continuous sequence, unreadable and duplicate files independently', async () => {
  const broken = file('missing.png', 'unavailable')
  broken.slice = () => { throw new Error() }
  const q = queue(group(), group(second, secondId, [file('duplicate.mov'), broken]), group(product, productId, [file('different.png', 'different')]))
  const result = await review(q)
  assert.equal(result.products, 2)
  assert.equal(result.count, 4)
  assert.equal(result.readable, 3)
  assert.equal(result.duplicates, 1)
  assert.deepEqual(result.issues.map(x=>x.kind), ['duplicate','readable'])
  assert.deepEqual(result.issues.map(x=>[x.group,x.sequence]), [[1,1],[1,2]])
  assert.deepEqual(checkSummary(result).filter(i=>i.bad).map(i=>i.label),['重复文件','文件可读性'])
  assert.equal(result.approval, null)
  assert.ok((await review(queue(group(),group(second,productId)))).issues.some(e=>e.kind==='product'))
})

test('review covers all 156 files in order and uses actual totals for the seven checks', async () => {
  const q = queue(...Array.from({length:8}, (_,i)=>group('商品'+i, String(800+i),
    Array.from({length:i<4 ? 20 : 19}, (_,j)=>file(j+'.MP4',i+'-'+j)))))
  const steps = []
  const result = await inspect(q, (n,issues) => {
    assert.equal(issues.length,0)
    steps.push(n)
  })
  assert.deepEqual(steps,Array.from({length:156},(_,i)=>i+1))
  assert.deepEqual(result.approval.rows,buildPlan(q.groups).flat())
  assert.deepEqual(checkSummary(result).map(i=>[i.label,i.value,i.bad]),[
    ['商品数量','8 个',false],['文件总数','156 个',false],['命名格式','全部正确',false],
    ['商品 ID','对应一致',false],['文件序号','连续无缺失',false],['重复文件','0 个',false],
    ['文件可读性','全部正常',false],
  ])
})

test('review pinpoints missing files in continued groups and never claims a complete duplicate check', async () => {
  const q = queue(group(),group(product, productId,[file('1.mov','x'),file('2.mov','y'),file('3.mov','z')]))
  delete q.groups[1].sources[0].file
  delete q.groups[1].sources[2].file
  const result = await review(q)
  assert.equal(result.approval,null)
  assert.deepEqual(result.issues.map(i=>[i.group,i.sequence]),[[1,2],[1,4]])
  assert.deepEqual(checkSummary(result).filter(i=>i.bad).map(i=>i.value),['未检查完整','2 / 4 正常'])
})

test('relink identical metadata by full contents even in reverse, never one selection for two entries', async () => {
  const a = file('sample.MOV','abc')
  const b = file('sample.MOV','abd')
  const { added } = await collectFiles(queue(), [a, b], () => {})
  const lost = queue({ ...group(), sources: added.map(({file,...rest})=>rest) })
  const partial = await relink(lost, [b])
  assert.deepEqual(partial.groups[0].sources.map(s=>s.file),[undefined,b])
  assert.equal((await review(partial)).approval, null)
  const complete = await relink(lost, [b,a])
  assert.deepEqual(complete.groups[0].sources.map(s=>s.file), [a,b])
  assert.ok((await review(complete)).approval)
  assert.ok((await relink(lost,[file(a.name,'xyz')])).groups[0].sources.every(s=>!s.file))
  const legacy = queue({ ...group(), sources: added.map(({file,fingerprint,...rest})=>rest) })
  assert.ok((await relink(legacy,[b])).groups[0].sources.every(s=>!s.file))
  assert.ok((await relink(legacy,[b,a])).groups[0].sources.every(s=>!s.file))
})

function testDestination() {
  const files = new Map(), writes = [], removed = []
  const faults = new Map()
  const folder = {
    name:'test',
    async removeEntry(name) { removed.push(name); files.delete(name) },
    async getFileHandle(name,options) {
      if (!files.has(name)) {
        if (!options?.create) throw new DOMException('missing','NotFoundError')
        files.set(name, file(name,''))
      }
      return {
        name,
        async isSameEntry(handle) { return name === handle.name },
        async getFile() { return files.get(name) },
        async createWritable() {
          writes.push(name)
          const problem = faults.get(name)
          if (problem === 'denied') throw new DOMException('denied','NotAllowedError')
          let data
          return {
            async write(blob) {
              if (problem === 'write') throw new Error()
              data = Buffer.from(await blob.arrayBuffer())
              if (problem === 'corrupt') data[data.length - 1] ^= 1
            },
            async close() { files.set(name, file(name, data)) },
            async abort() {},
          }
        },
      }
    }
  }
  const pick = async () => ({ async getDirectoryHandle(name,opts) {
    if (!opts?.create) throw new DOMException('missing','NotFoundError')
    return folder
  } })
  return { folder, pick, files, writes, removed, faults }
}

test('failed write and byte mismatch are cleaned up, retry writes only those files under the same names', async () => {
  const q = queue(group(product,productId,[file('a.mp4','a'),file('b.mp4','b'),file('c.mp4','c'),file('d.mp4','d'),file('e.mp4','e')]))
  const { approval } = await review(q)
  const [a,b,c,d,e] = approval.rows.map(r=>r.name)
  const dest = testDestination()
  dest.faults.set(b,'denied')
  dest.faults.set(c,'write')
  dest.faults.set(d,'corrupt')
  const error = await exportApproved(q,approval,()=>{},dest.pick,true).catch(e=>e)
  assert.ok(error instanceof PartialExportError)
  assert.equal(error.retry.folder,dest.folder)
  assert.deepEqual(error.retry.failures.map(f=>f.row.name),[b,c,d])
  assert.match(error.retry.failures[2].reason,/逐字节/)
  assert.deepEqual([...dest.files.keys()],[a,e])
  assert.deepEqual(dest.removed,[b,c,d])
  const tampered = { ...error.retry, failures: error.retry.failures.map(f => ({ ...f, row: { ...f.row, name:f.row.name + '·' } })) }
  await assert.rejects(exportApproved(q,approval,()=>{},dest.pick,true,tampered), /重试清单已改变/)
  dest.faults.clear()
  const updates=[]
  const noPicker = () => { throw Error('unexpected picker') }
  await assert.rejects(exportApproved({...q},approval,()=>{},noPicker,true,error.retry), /重新检查/)
  const folder = await exportApproved(q,approval,n=>updates.push(n),noPicker,true,error.retry)
  assert.equal(folder,dest.folder.name)
  assert.deepEqual(updates,[1,2,3])
  assert.deepEqual(dest.writes,[a,b,c,d,e,b,c,d])
  assert.equal(await dest.files.get(d).text(),'d')
})

test('a moved source leaves no placeholder, retry accepts only original bytes and preserves previous successes', async () => {
  const files = [file('a.mp4','abc'),file('b.mp4','def')]
  const { added } = await collectFiles(queue(), files, () => {})
  const q = queue({ ...group(), sources:added })
  const { approval } = await review(q)
  const dest = testDestination()
  files[0].slice = () => { throw new Error('moved') }
  const error = await exportApproved(q,approval,()=>{},dest.pick,true).catch(e=>e)
  assert.ok(error instanceof PartialExportError)
  assert.equal(dest.files.size,1)
  assert.equal(dest.writes.length,1)
  assert.equal(dest.removed.length,0)
  const wrong = await reconnectFailures(error.retry,[file('a.mp4','abx')],()=>{})
  assert.equal(wrong.matched,0)
  const recovered = await reconnectFailures(wrong.retry,[file('a.mp4','abc')],()=>{})
  assert.equal(recovered.matched,1)
  const updated = recovered.retry.approval
  await exportApproved(updated.session,updated,()=>{},dest.pick,true,recovered.retry)
  assert.ok((await review(updated.session)).approval)
  assert.equal(await dest.files.get(approval.rows[0].name).text(),'abc')
  assert.equal(dest.writes.length,2)
})

test('neither failure cleanup nor retry overwrites an unrelated existing target', async () => {
  const q = queue(group())
  const { approval } = await review(q)
  const dest = testDestination()
  const name = approval.rows[0].name
  dest.files.set(name, file(name,'someone else'))
  const failure = await exportApproved(q,approval,()=>{},dest.pick).catch(e=>e)
  assert.ok(failure instanceof PartialExportError)
  await assert.rejects(exportApproved(q,approval,()=>{},dest.pick,false,failure.retry),PartialExportError)
  assert.deepEqual(dest.writes,[])
  assert.deepEqual(dest.removed,[])
  assert.equal(await dest.files.get(name).text(),'someone else')
})

const noop = () => {}

test('custom segments, ID-free continuation and high-water numbering agree through export and in-place undo', async () => {
  const rule = { ...BUILTIN_RULE, id: 'custom', name: '主图', builtin: false, prefix: '发布',
    separator: '_', mid_tag: '', require_id: false, seq_pad: 3 }
  const a = { ...group('Tea', ''), startSeq: 7 }
  const b = { ...group('tea', '', [file('two.JPG', 'second')]), startSeq: 2 }
  const c = group('TEA', '', [file('three.JPG', 'third')])
  const q = { ...queue(a, b, c), type: rule.name, ruleId: rule.id }
  const plan = buildPlan(q.groups, rule)
  assert.deepEqual(plan.flat().map(r => r.sequence), [7, 2, 8])
  assert.equal(filename(a, 7, '.mp4', rule), '发布_Tea_lh_20261215_007.mp4')
  assert.deepEqual(validatePlan(q, undefined, rule), [])
  assert.ok(validatePlan({ ...q, ruleUpdatedAt: 'old' }, plan, { ...rule, updated_at: 'new' })
    .some(issue => issue.message.includes('规则已更改')))
  for (const r of [rule, BUILTIN_RULE, { ...rule, require_id: true, id_separator: '-' }]) {
    const parts = buildFilenameSegments(r, group(), 7, '.JPG')
    assert.equal(parts.map(p => p.text).join(''), filename(group(), 7, '.JPG', r))
    assert.equal(parts.some(p => p.kind === 'id'), r.require_id)
    assert.equal(previousProductId(filename(group(), 7, '.JPG', r)), r.require_id ? productId : undefined)
  }
  const report = await inspect(q, noop, rule)
  assert.equal(report.products, 1)
  assert.ok(report.approval)
  const parent = folderStore()
  const name = await exportApproved(q, report.approval, noop, async () => parent, false, undefined, rule)
  assert.match(name, /^主图-\d{8}-\d{6}$/)
  assert.deepEqual([...parent.folders.get(name).files.keys()], plan.flat().map(r => r.name))
  const disk = testDestination()
  for (const row of plan.flat()) disk.files.set(row.source.name, row.source.file)
  const rename = await prepareRename(q, report.approval, noop, async () => disk.folder, rule)
  const result = await rename.apply(q, noop)
  assert.equal(result.completed, 3)
  assert.deepEqual([...disk.files.keys()], plan.flat().map(r => r.name))
  const undo = await prepareUndo(result.session, result.undo, noop)
  assert.equal((await undo.apply(result.session, noop)).completed, 3)
  assert.deepEqual([...disk.files.keys()], ['one.mp4', 'two.JPG', 'three.JPG'])
  plan[0][0].sequence++
  assert.ok(validatePlan(q, plan, rule).some(issue => issue.kind === 'sequence'))
  await assert.rejects(exportApproved(q, report.approval, noop, async () => parent, false, undefined, { ...rule, prefix: '变更' }))
})

test('manual dates and sequences survive staging and editing and cannot create invalid or duplicate numbers', () => {
  const draft = { ...group(), date: '20280229', startSeq: 9999 }
  const first = stage({ ...queue(), draft }, day)
  assert.equal(first.groups[0].date, '20280229')
  assert.equal(buildPlan(first.groups)[0][0].sequence, 9999)
  const edited = stage({ ...first, editing: 0, draft: { ...draft, date: '20270101' } }, day)
  assert.equal(edited.groups[0].date, '20270101')
  assert.equal(stage({ ...edited, editing: 0, draft: { ...draft, date: '' } }, day).groups[0].date, '20270101')
  for (const startSeq of [0, -4, 1.5, 10000, NaN, '1']) assert.throws(() => stage({ ...queue(), draft: { ...draft, startSeq } }))
  for (const date of ['00000101', '20260229', '20261232', '2026-12-25', '２０２６１２２５']) assert.throws(() => stage({ ...queue(), draft: { ...draft, date } }))
  const issues = validatePlan(queue(draft, draft))
  assert.ok(issues.some(i => i.kind === 'sequence'))
  assert.ok(issues.some(i => i.message.includes('重名')))
})

test('natural sort is stable and cleanup is explicit and field-specific', () => {
  const sources = ['A10.jpg', 'a2.jpg', 'A2.JPG', 'a1.jpg'].map(name => mediaSource(file(name)))
  assert.deepEqual(naturalSortSources(sources), [sources[3], sources[1], sources[2], sources[0]])
  assert.equal(sources[0].name, 'A10.jpg')
  const raw = ' Ｔｅａ　〇 \n\t１-２·三'
  assert.ok(fieldError({ ...group(), product: raw }))
  assert.equal(sanitizeFieldInput('product', raw), 'Tea〇12三')
  assert.equal(sanitizeFieldInput('creator', ' ｗＷ\r\n'), 'wW')
  assert.equal(sanitizeFieldInput('id', '００２x\n3'), '0023')
})

test('old product IDs are taken from a complete naming suffix only and keep leading zeros', () => {
  assert.equal(previousProductId('test/' + filename(group(product,'00012'),102,'.MOV')), '00012')
  assert.equal(previousProductId('test/' + filename(group(),1,'.mp4') + '/another.mp4'), undefined)
  assert.equal(previousProductId('my+012.mp4'), undefined)
})

test('a shared directory keeps groups separate across selections, renames only selected files and undoes in place', async () => {
  const dest = testDestination()
  const media = ['10.mp4','2.mp4','3.mp4','left.mp4','notes.txt']
  for (const name of media) dest.files.set(name, file(name, name))
  const untouched = dest.files.get('left.mp4')
  dest.folder.values = async function* () {
    for (const name of dest.files.keys()) yield { kind: 'file', ...await this.getFileHandle(name) }
  }
  let q = queue()
  const listing = await listMedia(dest.folder)
  assert.deepEqual(folderItems(listing,q).map(r => r.path), ['test/2.mp4','test/3.mp4','test/10.mp4','test/left.mp4'])
  async function add(source, name, id, path) {
    const inputs = await selectedMedia(source, ['test/' + path])
    const {added} = await collectFiles(q, inputs, noop)
    q = stage({...q, draft: {...group(name,id,[]), sources:added}}, day)
  }
  await add(listing,product,productId,'10.mp4')
  const reopened = await listMedia({...dest.folder, isSameEntry: async h => h === dest.folder},q)
  assert.equal(reopened.root, dest.folder)
  await add(reopened,second,secondId,'2.mp4')
  assert.deepEqual(folderItems(reopened,q).map(r => r.usedBy), [second,undefined,product,undefined])
  await add(reopened,product,productId,'3.mp4')
  const {approval} = await review(q)
  const plan = await prepareRename(q,approval,noop,() => assert.fail('asked for the same directory again'))
  assert.deepEqual(plan.pairs.map(p => [p.from,p.id,p.to]), [
    ['test/10.mp4',productId,filename(group(),1,'.mp4')],
    ['test/2.mp4',secondId,filename(group(second,secondId),1,'.mp4')],
    ['test/3.mp4',productId,filename(group(),2,'.mp4')],
  ])
  const result = await plan.apply(q,noop)
  assert.equal(result.completed,3)
  for (const pair of plan.pairs) assert.equal('test/' + await dest.files.get(pair.to).text(),pair.from)
  assert.equal(dest.files.get('left.mp4'),untouched)
  assert.deepEqual(dest.removed,['10.mp4','2.mp4','3.mp4'])
  const reverse = await prepareUndo(result.session,result.undo,noop)
  assert.equal((await reverse.apply(result.session,noop)).completed,3)
  for (const name of media) assert.equal(await dest.files.get(name).text(),name)
})

test('dragged files reuse an authorized parent, otherwise ask once and verify file identity before writing', async () => {
  const dest = testDestination()
  const f = file('clip.mp4')
  dest.files.set(f.name,f)
  const handle = {kind:'file', ...await dest.folder.getFileHandle(f.name)}
  const data = {files:[f],items:[{kind:'file',getAsFileSystemHandle:async () => handle}]}
  dest.folder.resolve = async h => h === handle ? [f.name] : null
  const [bound] = await droppedMedia(data,dest.folder)
  assert.equal(bound.path,'test/clip.mp4')
  assert.equal(bound.origin.root,dest.folder)
  const q = queue(group(product,productId,await droppedMedia(data)))
  const {approval} = await review(q)
  let picks = 0
  const plan = await prepareRename(q,approval,noop,async start => {
    assert.equal(start,handle)
    picks++
    return dest.folder
  })
  assert.equal(picks,1)
  dest.folder.requestPermission = async () => 'denied'
  await assert.rejects(plan.apply(q,noop), /写入权限/)
  handle.isSameEntry = async () => false
  await assert.rejects(prepareRename(q,approval,noop,async () => dest.folder),/原文件不同/)
  assert.deepEqual(dest.writes,[])
  assert.deepEqual(dest.removed,[])
})

function originalFolder(q) {
  const dest = testDestination()
  for (const g of q.groups) for (const s of g.sources) dest.files.set(s.name,s.file)
  dest.pick = async () => dest.folder
  return dest
}

test('in-place review is read-only, verified rename and undo preserve bytes and refresh the queue', async () => {
  const q = queue(group(product,productId,[file('old video.MOV','video'),file('旧图.png','image')]),group(second,secondId,[file('1.mp4','another')]))
  const dest = originalFolder(q)
  dest.files.set('untouched.txt',file('untouched.txt','leave'))
  const {approval} = await review(q)
  const plan = await prepareRename(q,approval,noop,dest.pick)
  assert.equal(plan.pairs.length,3)
  assert.equal(dest.writes.length,0)
  assert.equal(dest.removed.length,0)
  const result = await plan.apply(q,noop)
  assert.equal(result.completed,3)
  assert.equal(result.error,'')
  assert.equal(dest.files.size,4)
  assert.deepEqual(dest.removed,['old video.MOV','旧图.png','1.mp4'])
  for (const row of approval.rows) {
    assert.equal(await dest.files.get(row.name).text(),await row.source.file.text())
    assert.equal(result.session.groups[row.group].sources[row.sequence-1].name,row.name)
  }
  await assert.rejects(plan.apply(q,noop), /重新检查/)
  const next = result.session
  const again = await prepareRename(next,(await review(next)).approval,noop,dest.pick)
  assert.equal(again.pairs.length,0)
  dest.files.set('old video.MOV',file('old video.MOV','somebody else'))
  await assert.rejects(prepareUndo(next,result.undo,noop),/已存在/)
  dest.files.delete('old video.MOV')
  const reverse = await prepareUndo(next,result.undo,noop)
  const restored = await reverse.apply(next,noop)
  assert.equal(restored.completed,3)
  assert.equal(restored.undo,undefined)
  assert.equal(await dest.files.get('old video.MOV').text(),'video')
  assert.equal(await dest.files.get('旧图.png').text(),'image')
  assert.equal(await dest.files.get('untouched.txt').text(),'leave')
  assert.equal(dest.files.size,4)
  assert.ok((await review(restored.session)).approval)
})

test('the entire batch must pass source and collision checks before any writes',async()=>{
  const q=queue(group(product,productId,[file('a.mp4','aaa'),file('b.mp4','bbb')]))
  const {approval}=await review(q)
  let picks=0
  await assert.rejects(prepareRename(q,null,noop,()=>{picks++}),/重新检查/)
  await assert.rejects(prepareRename({...q},approval,noop,()=>{picks++}),/重新检查/)
  assert.equal(picks,0)
  const dest=originalFolder(q)
  const name=approval.rows[1].name
  dest.files.set(name,file(name,'occupied'))
  await assert.rejects(prepareRename(q,approval,noop,dest.pick),/已存在/)
  dest.files.delete(name)
  dest.files.set('b.mp4',file('b.mp4','cbc'))
  await assert.rejects(prepareRename(q,approval,noop,dest.pick),/不一致/)
  dest.files.delete('b.mp4')
  await assert.rejects(prepareRename(q,approval,noop,dest.pick),/未找到/)
  assert.deepEqual(dest.writes,[])
  assert.deepEqual(dest.removed,[])
})

test('post-confirmation mutations, collisions and write faults keep originals safe',async()=>{
  for (const fault of ['corrupt','write','denied','newTarget','sourceChanged','locked']) {
    const q=queue(group())
    const {approval}=await review(q)
    const dest=originalFolder(q)
    const name=approval.rows[0].name
    const plan=await prepareRename(q,approval,noop,dest.pick)
    if (fault==='newTarget') dest.files.set(name,file(name,'external'))
    else if (fault==='sourceChanged') dest.files.set('one.mp4',file('one.mp4','changed!'))
    else if (fault==='locked') dest.folder.removeEntry=async()=>{throw new DOMException('busy','NoModificationAllowedError')}
    else dest.faults.set(name,fault)
    const result=await plan.apply(q,noop)
    assert.ok(result.error,fault)
    assert.equal(result.completed,0)
    assert.equal(await dest.files.get('one.mp4').text(),fault==='sourceChanged'?'changed!':'original')
    if(fault==='newTarget') assert.equal(await dest.files.get(name).text(),'external')
    else if(fault==='locked') assert.equal(await dest.files.get(name).text(),'original')
    else assert.equal(dest.files.has(name),false)
  }
})

test('interrupted rename stops at the failed item and can undo just the completed files',async()=>{
  const q=queue(group(product,productId,[file('1.mp4','a'),file('2.mp4','b'),file('3.mp4','c')]))
  const {approval}=await review(q)
  const dest=originalFolder(q)
  dest.faults.set(approval.rows[1].name,'corrupt')
  const plan=await prepareRename(q,approval,noop,dest.pick)
  const result=await plan.apply(q,noop)
  assert.equal(result.completed,1)
  assert.match(result.error,/逐字节/)
  assert.equal(result.undo.jobs.length,1)
  assert.deepEqual(dest.writes,approval.rows.slice(0,2).map(r=>r.name))
  assert.equal(await dest.files.get('2.mp4').text(),'b')
  assert.equal(await dest.files.get('3.mp4').text(),'c')
  const undo=await prepareUndo(result.session,result.undo,noop)
  assert.equal((await undo.apply(result.session,noop)).completed,1)
  assert.equal(await dest.files.get('1.mp4').text(),'a')
})

test('folder imports stay in the original child and never search or create another path',async()=>{
  const q=queue(group())
  const src=q.groups[0].sources[0]
  src.path='test/sub/one.mp4'
  const dest=originalFolder(q)
  const {approval}=await review(q)
  const pick=async()=>({name:'test',getDirectoryHandle:async(name,opts)=>{
    assert.equal(opts,undefined)
    assert.equal(name,'sub')
    return dest.folder
  }})
  const plan=await prepareRename(q,approval,noop,pick)
  const result=await plan.apply(q,noop)
  assert.equal(result.session.groups[0].sources[0].path,'test/sub/'+approval.rows[0].name)
  src.path='test/../one.mp4'
  await assert.rejects(prepareRename(q,approval,noop,pick),/路径无效/)
  src.path='other/sub/one.mp4'
  await assert.rejects(prepareRename(q,approval,noop,pick),/不同根目录/)
})

test('relinking a moved folder uses the newly selected relative path for in-place review', async () => {
  const { added: [source] } = await collectFiles(queue(), [file('one.mp4')], noop)
  const saved = queue({ ...group(), sources: [{ ...source, file: undefined, path: 'old/one.mp4' }] })
  const selected = Object.assign(file('one.mp4'), { webkitRelativePath: 'new/sub/one.mp4' })
  const q = await relink(saved, [selected])
  const dest = originalFolder(q)
  const pick = async () => ({ name: 'new', getDirectoryHandle: async name => {
    assert.equal(name, 'sub')
    return dest.folder
  } })
  const plan = await prepareRename(q, (await review(q)).approval, noop, pick)
  assert.equal(plan.pairs[0].from, 'new/sub/one.mp4')
  assert.equal(dest.writes.length, 0)
})

const { smartParseExample, formatRuleDate, sourceStem, ruleBlocks } = await load('namingRules')
const { ruleFieldValue, setRuleFieldValue, ruleHasProductIdPair, fieldProblems, pending, productKey, groupTitle } = await load('naming')
const free = blocks => ({ id: 'any', name: '自由命名', builtin: false, blocks })
const freeQueue = (rule, ...groups) => ({ ...queue(...groups), type: rule.name, ruleId: rule.id })
const noSlots = (...names) => ({
  ...blankGroup(), sources: names.map((name, i) => mediaSource(file(name, name + i))),
})

test('examples preserve connectors and strip media extensions, with optional unique inferred identities', () => {
  const blocks = smartParseExample('  20261225-美团买药-感冒立减_001+009876-lh-审核版.MOV  ')
  assert.deepEqual(blocks.map(b => b.kind), ['date', 'fixed', 'fixed', 'seq', 'field', 'creator', 'fixed'])
  assert.deepEqual(blocks.map(b => b.joiner), ['', '-', '-', '_', '+', '-', '-'])
  assert.equal(blocks[0].format, 'YYYYMMDD')
  assert.equal(blocks[3].pad, 3)
  assert.equal(blocks[4].label, '编号ID')
  assert.equal(blocks[4].charset, 'digits')
  assert.equal(blocks[4].group_by, true)
  assert.equal(blocks[6].text, '审核版')
  assert.equal(new Set(blocks.map(b => b.id)).size, blocks.length)
  const draft = setRuleFieldValue({ ...blankGroup('lh'), date: '20261225' }, blocks[4].id, '009876')
  assert.equal(filename(draft, 1, '.MOV', free(blocks)), '20261225-美团买药-感冒立减_001+009876-lh-审核版.MOV')
  for (const ext of ['.mp4', '.jpg', '.png', '.WEBP', '']) {
    const parsed = smartParseExample('0102+abcd-zz_01' + ext)
    assert.deepEqual(parsed.map(b => b.kind), ['date', 'creator', 'fixed', 'seq'])
    assert.equal(parsed[0].format, 'MMDD')
    assert.equal(parsed[3].pad, 2)
  }
  assert.deepEqual(smartParseExample('  '), [])
  assert.equal(smartParseExample('0001')[0].pad, 4)
  assert.equal(smartParseExample('20261332')[0].kind, 'field')
  assert.equal(smartParseExample('封面.txt')[0].text, '封面.txt')
  for (const raw of ['-开头--中间_+结尾+', '++', '甲-乙++丙']) {
    assert.equal(filename(blankGroup(), 1, '', free(smartParseExample(raw))), raw)
  }
})

test('automatic blocks skip absent form checks and number the entire batch continuously', async () => {
  const rule = free(smartParseExample('20261225-审核版_001.mp4'))
  const draft = { ...noSlots('v.mp4', 'y.jpg'), creator: '??', product: ' ', id: 'bad' }
  assert.equal(productKey(draft, rule), '')
  assert.equal(ruleHasProductIdPair(rule), false)
  const first = stage({ ...freeQueue(rule), draft }, day, 'lh', rule)
  const q = stage({ ...first, draft: noSlots('z.PNG') }, day, 'lh', rule)
  const report = await inspect(q, noop, rule)
  assert.deepEqual(report.approval.rows.map(row => row.name),
    ['20261215-审核版_001.mp4', '20261215-审核版_002.jpg', '20261215-审核版_003.PNG'])
  assert.equal(checkSummary(report).find(i => i.label === '商品 ID').value, '无需填写')
  assert.equal(checkSummary(report).find(i => i.label === '文件组数').value, '2 组')
  const listing = { name: '目录', entries: new Map([['目录/z.PNG', null]]) }
  assert.equal(folderItems(listing, q, rule)[0].usedBy, '第 2 组 · 自由命名')
  assert.equal(groupTitle(draft, 1, rule), '第 2 组 · 自由命名')
  for (const [format, output] of Object.entries({
    YYYYMMDD: day, YYMMDD: '261215', MMDD: '1215', 'YYYY-MM-DD': '2026-12-15',
  })) {
    assert.equal(formatRuleDate(day, format), output)
    assert.equal(filename({ ...draft, date: day }, 1, '.png', free([{ ...rule.blocks[0], format }])), output + '.png')
  }
  assert.equal(pending({ ...q, draft: { ...blankGroup(), id: 'ignored' } }, rule), false)
})

test('custom fields validate literal inputs and group sequences by a collision-free tuple', async () => {
  const blocks = [
    { id: 'campaign', kind: 'field', label: '活动', charset: 'alnum_cn', joiner: '' },
    { id: 'store', kind: 'field', label: '门店', charset: 'alnum', joiner: '_', group_by: true },
    { id: 'code', kind: 'field', label: '代码', charset: 'digits', joiner: '+', group_by: true },
    { id: 'n', kind: 'seq', pad: 4, joiner: '-' },
    { id: 'end', kind: 'fixed', text: '审核版', joiner: '' },
  ]
  const rule = free(blocks)
  const input = (campaign, store, code) => ({ ...noSlots(campaign + store + code + '.MOV'), values: { campaign, store, code } })
  const a = input('春季', 'A1', '23'), b = input('冬季', 'A12', '3'), c = input('冬季', 'a1', '23')
  const plan = buildPlan([a, b, c], rule)
  assert.deepEqual(plan.flat().map(row => row.name),
    ['春季_A1+23-0001审核版.MOV', '冬季_A12+3-0001审核版.MOV', '冬季_a1+23-0002审核版.MOV'])
  assert.ok((await inspect(freeQueue(rule, a, b, c), noop, rule)).approval)
  assert.equal(groupTitle(a, 0, rule), '春季')
  assert.equal(pending({ ...freeQueue(rule), draft: { ...blankGroup(), values: { code: '7' } } }, rule), true)
  const ungrouped = free(blocks.map(b => ({ ...b, group_by: false })))
  assert.notEqual(productKey(a, ungrouped), productKey(c, ungrouped))
  const issues = fieldProblems(input('促 销', 'A一', '０1'), rule)
  assert.deepEqual(issues.map(i => i.field), ['campaign', 'store', 'code'])
  assert.match(issues[1].message, /门店.*第 2 位/)
  assert.equal(sanitizeFieldInput('alnum', '中文Ａ２.- X'), 'A2X')
  assert.equal(sanitizeFieldInput('digits', ' ID０３ '), '03')
  assert.equal(sanitizeFieldInput('alnum_cn', ' 春季A +２'), '春季A2')
  assert.equal(ruleFieldValue(setRuleFieldValue(a, 'store', ''), blocks[1]), '')
  assert.equal(ruleFieldValue(a, blocks[1]), 'A1')
  const segments = buildFilenameSegments(rule, a, 1, '.MOV')
  assert.deepEqual(segments.filter(s => !['ext','sep'].includes(s.kind)).map(s => s.blockId), blocks.map(b => b.id))
  assert.equal(segments.map(s => s.text).join(''), plan[0][0].name)
})

test('per-source original names are retained, with global Windows, length and normalized collision guards even without seq', async () => {
  const original = { id: 'raw', kind: 'original', joiner: '' }
  const rule = free([original, { id: 'end', kind: 'fixed', text: '审核版', joiner: '+' }])
  const g = { ...noSlots('A.b.MOV', 'Z.jpeg'), startSeq: -5, date: 'invalid' }
  const q = freeQueue(rule, g)
  const report = await inspect(q, noop, rule)
  assert.deepEqual(report.approval.rows.map(row => row.name), ['A.b+审核版.MOV', 'Z+审核版.jpeg'])
  assert.equal(checkSummary(report).find(i => i.label === '文件序号').value, '无需编号')
  assert.equal(sourceStem('dir\\sub/a.b.mp4'), 'a.b')
  const target = folderStore()
  const folder = await exportApproved(q, report.approval, noop, async () => target, false, undefined, rule)
  assert.deepEqual([...target.folders.get(folder).files.keys()], ['A.b+审核版.MOV', 'Z+审核版.jpeg'])
  const identity = free([original])
  for (const names of [['a.jpg', 'A.JPG'], ['e\u0301.jpg', 'é.JPG'], ['a:b.mp4'], ['x\u202e.jpg'],
    ['x?.jpg'], ['CON.mp4'], ['NUL.txt.jpg'], ['长'.repeat(84) + '.jpg']]) {
    const invalid = freeQueue(identity, noSlots(...names))
    assert.equal((await inspect(invalid, noop, identity)).approval, null, names.join())
  }
  const same = free([{ kind: 'fixed', text: '静图', id: 'f', joiner: '' }])
  const issues = validatePlan(freeQueue(same, noSlots('x.png'), noSlots('y.PNG')), undefined, same)
  assert.ok(issues.some(i => i.message.includes('重名')))
  assert.ok(!issues.some(i => i.kind === 'sequence'))
})

test('block values override old slots, survive metadata recovery and reject bad storage', () => {
  const { blocks, ...legacy } = BUILTIN_RULE
  assert.deepEqual(ruleBlocks(legacy), blocks)
  assert.equal(ruleHasProductIdPair(legacy), true)
  const updated = setRuleFieldValue(setRuleFieldValue(group(), 'product', '纸'), 'id', '001')
  assert.equal(updated.product, updated.values.product)
  assert.equal(updated.id, updated.values.id)
  assert.equal(productKey(updated), '001')
  assert.ok(validatePlan(queue(updated, { ...updated, values: { product: '水', id: '001' } })).some(i => i.kind === 'product'))
  const entries = new Map()
  globalThis.sessionStorage = { setItem:(k,v) => entries.set(k,v), getItem:k => entries.get(k), removeItem:k => entries.delete(k) }
  try {
    const draft = setRuleFieldValue(setRuleFieldValue(updated, 'file', '名称'), 'origin', '来源')
    const q = { ...queue(), draft }
    remember(q)
    assert.deepEqual(restore().draft.values, draft.values)
    assert.equal(restore().draft.sources[0].file, undefined)
    for (const values of [[], null, { field: 123 }, { 'bad/key': 'x' }, { file: {} }]) {
      entries.set(storageKey, JSON.stringify({ ...q, draft: { ...draft, values } }))
      assert.deepEqual(restore(), emptySession())
    }
  } finally { delete globalThis.sessionStorage }
})
