import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { build } from 'rolldown'

const require = createRequire(import.meta.url)
const bundle = await build({
  input: fileURLToPath(new URL('../src/archiveQueries.ts', import.meta.url)),
  write: false, platform: 'node', external: ['react'], output: { format: 'esm' },
})
const source = bundle.output.find((item) => item.type === 'chunk').code
  .replaceAll('"react"', JSON.stringify(pathToFileURL(require.resolve('react')).href))
const { readArchiveQuery, getArchiveQuerySnapshot, invalidateArchiveQueries, clearArchiveQueries } =
  await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)

test('pages append without duplicates, reuse cache and reject a pre-mutation refresh', async (context) => {
  const key = 'view=page&section=history&day=2026-11-18'
  let resolve
  const fetch = context.mock.method(globalThis, 'fetch', () => new Promise((done) => { resolve = done }))
  const first = readArchiveQuery(key)
  assert.equal(readArchiveQuery(key), first)
  resolve(Response.json({ items: [{ id: 'a' }, { id: 'b' }], next_cursor: 'next', total: 3, templates: [{ name: 'A', count: 2 }] }))
  await first
  await readArchiveQuery(key)
  assert.equal(fetch.mock.callCount(), 1)
  const more = readArchiveQuery(key, false, true)
  assert.match(fetch.mock.calls[1].arguments[0], /cursor=next/)
  resolve(Response.json({ items: [{ id: 'b' }, { id: 'c' }], next_cursor: null, total: 3, templates: [{ name: 'A', count: 3 }] }))
  await more
  assert.deepEqual(getArchiveQuerySnapshot(key).data.templates, [{ name: 'A', count: 3 }])
  assert.deepEqual(getArchiveQuerySnapshot(key).data.items.map((item) => item.id), ['a', 'b', 'c'])

  const oldRead = readArchiveQuery(key, true)
  invalidateArchiveQueries()
  resolve(Response.json({ items: [{ id: 'outdated' }] }))
  await oldRead
  assert.equal(getArchiveQuerySnapshot(key).data.items.length, 3)
  const retry = readArchiveQuery(key)
  resolve(new Response(null, { status: 503 }))
  await retry
  assert.equal(getArchiveQuerySnapshot(key).data.items.length, 3)
  assert.ok(getArchiveQuerySnapshot(key).error)
})

test('changing sessions or losing access clears the cached team folder', async (context) => {
  const key = 'view=page&scope=team&folder=sample'
  let respond
  context.mock.method(globalThis, 'fetch', () => new Promise(resolve => { respond = resolve }))
  const first = readArchiveQuery(key)
  respond(Response.json({ items: [{ id: 'shared' }] }))
  await first
  const refresh = readArchiveQuery(key, true)
  clearArchiveQueries()
  respond(Response.json({ items: [{ id: 'from-previous-session' }] }))
  await refresh
  assert.deepEqual(getArchiveQuerySnapshot(key).data, {})

  const signedIn = readArchiveQuery(key)
  respond(Response.json({ items: [{ id: 'shared' }] }))
  await signedIn
  const expired = readArchiveQuery(key, true)
  respond(Response.json({ detail: '请重新登录' }, { status: 401 }))
  await expired
  assert.deepEqual(getArchiveQuerySnapshot(key).data, {})
  assert.match(getArchiveQuerySnapshot(key).error, /重新登录/)
})

const newSession = name => import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}#${name}`)

test('independent devices revalidate cached public records after another device exports or deletes', async (context) => {
  const storage = mockStorage(context)
  let clock = Date.now()
  context.mock.method(Date, 'now', () => clock)
  let folders = []
  context.mock.method(globalThis, 'fetch', async url => {
    assert.match(url, /scope=team/)
    assert.doesNotMatch(url, /viewer=/)
    return Response.json({ folders })
  })
  const devices = []
  for (const name of ['desktop-zs', 'desktop-wl', 'phone-zs', 'anonymous']) {
    storage.clear() // Each device has its own initially empty persistent cache.
    const app = await newSession(`sync-${name}`)
    const key = app.folderQueryKey('history', name === 'anonymous' ? undefined : name)
    await app.readArchiveQuery(key)
    devices.push({ app, key })
  }
  folders = [{ username: 'zs', day: '2026-12-04', count: 8 }, { username: 'wl', day: '2026-12-04', count: 8 }]
  clock += 60001
  for (const { app, key } of devices) {
    await app.readArchiveQuery(key)
    assert.deepEqual(app.getArchiveQuerySnapshot(key).data.folders, folders)
  }
  folders = [{ username: 'zs', day: '2026-12-04', count: 7 }, { username: 'wl', day: '2026-12-04', count: 8 }]
  clock += 60001
  for (const { app, key } of devices) {
    await app.readArchiveQuery(key)
    assert.deepEqual(app.getArchiveQuerySnapshot(key).data.folders, folders)
    app.clearArchiveQueries()
  }
})

function mockStorage(context) {
  const entries = new Map()
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, value),
    removeItem: key => entries.delete(key),
  } })
  context.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original)
    else delete globalThis.localStorage
  })
  return entries
}

test('lightweight polling skips unchanged lists, refreshes visible changes, and invalidates closed pages', async context => {
  mockStorage(context)
  const app = await newSession('lightweight-sync')
  let version = 'a'.repeat(32)
  let count = 1
  const requests = []
  context.mock.method(globalThis, 'fetch', async url => {
    requests.push(url)
    if (url === '/api/composition-archive/version') return Response.json({ version })
    return Response.json({ folders: [{ day: '2026-12-04', count }] }, { headers: { 'X-Archive-Version': version } })
  })
  const key = app.folderQueryKey('history')
  const closedKey = app.folderQueryKey('trash')
  await app.readArchiveQuery(key)
  await app.readArchiveQuery(closedKey)
  const stop = app.subscribeArchiveQuery(key, () => {})
  const signal = new AbortController().signal
  for (let index = 0; index < 6; index++) await app.checkArchiveVersion(signal)
  assert.equal(requests.filter(url => !url.endsWith('/version')).length, 2)
  version = 'b'.repeat(32)
  count = 2
  await app.checkArchiveVersion(signal)
  assert.equal(requests.filter(url => !url.endsWith('/version')).length, 3)
  assert.equal(app.getArchiveQuerySnapshot(key).data.folders[0].count, 2)
  assert.equal(app.getArchiveQuerySnapshot(closedKey).data.folders[0].count, 1)
  await app.readArchiveQuery(closedKey)
  assert.equal(app.getArchiveQuerySnapshot(closedKey).data.folders[0].count, 2)
  stop()
  app.clearArchiveQueries()
})

test('pausing version-triggered refresh keeps cached data and retries after resuming', async context => {
  mockStorage(context)
  const app = await newSession('cancel-background-sync')
  const key = app.folderQueryKey('history')
  let version = 'a'.repeat(32), block = false
  let started
  const waiting = new Promise(resolve => { started = resolve })
  context.mock.method(globalThis, 'fetch', (url, { signal }) => {
    if (url.endsWith('/version')) return Promise.resolve(Response.json({ version }))
    if (block) return new Promise((resolve, reject) => {
      started()
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
    return Promise.resolve(Response.json({ folders: [{ day: '2026-12-04', count: version.startsWith('a') ? 1 : 2 }] }, { headers: { 'X-Archive-Version': version } }))
  })
  await app.readArchiveQuery(key)
  const stop = app.subscribeArchiveQuery(key, () => {})
  version = 'b'.repeat(32)
  block = true
  const abort = new AbortController()
  const pending = app.checkArchiveVersion(abort.signal)
  await waiting
  abort.abort()
  await pending
  assert.equal(app.getArchiveQuerySnapshot(key).data.folders[0].count, 1)
  assert.equal(app.getArchiveQuerySnapshot(key).error, '')
  block = false
  await app.checkArchiveVersion(new AbortController().signal)
  assert.equal(app.getArchiveQuerySnapshot(key).data.folders[0].count, 2)
  stop()
  app.clearArchiveQueries()
})

test('cross-device sync preserves expanded pages and never labels mixed-version pagination as current', async context => {
  mockStorage(context)
  const app = await newSession('expanded-pages-sync')
  const key = 'view=page&section=history&scope=team'
  let version = 'a'.repeat(32)
  let items = Array.from({ length: 140 }, (_, index) => ({ id: `image-${index}` }))
  const urls = []
  context.mock.method(globalThis, 'fetch', async url => {
    urls.push(url)
    if (url.endsWith('/version')) return Response.json({ version })
    const params = new URL(url, 'https://workbench.test').searchParams
    const start = Number(params.get('cursor') || 0), limit = Number(params.get('limit') || 20)
    return Response.json({ items: items.slice(start, start + limit), total: items.length,
      next_cursor: start + limit < items.length ? String(start + limit) : null }, { headers: { 'X-Archive-Version': version } })
  })
  await app.readArchiveQuery(key)
  version = 'b'.repeat(32)
  items = items.slice(1) // Another device deletes an earlier-page record during pagination.
  await app.readArchiveQuery(key, false, true)
  assert.equal(app.getArchiveQuerySnapshot(key).data.version, undefined)
  const stop = app.subscribeArchiveQuery(key, () => {})
  const signal = new AbortController().signal
  await app.checkArchiveVersion(signal)
  assert.equal(app.getArchiveQuerySnapshot(key).data.items.some(item => item.id === 'image-0'), false)
  while (app.getArchiveQuerySnapshot(key).data.next_cursor) await app.readArchiveQuery(key, false, true)
  assert.equal(app.getArchiveQuerySnapshot(key).data.items.length, 139)
  version = 'c'.repeat(32)
  items = items.slice(1)
  const before = urls.length
  await app.checkArchiveVersion(signal)
  const refreshed = app.getArchiveQuerySnapshot(key).data
  assert.equal(refreshed.items.length, 138)
  assert.equal(refreshed.items[0].id, 'image-2')
  assert.equal(refreshed.next_cursor, null)
  assert.equal(refreshed.version, version)
  assert.equal(urls.length - before, 3) // One version query plus two bounded pages.
  await app.checkArchiveVersion(signal)
  assert.equal(urls.length - before, 4)
  stop()
  app.clearArchiveQueries()
})

test('public directory survives reload for all viewers, ignores old scoped caches and honors expiry', async (context) => {
  const entries = mockStorage(context)
  let respond
  const fetch = context.mock.method(globalThis, 'fetch', () => new Promise(resolve => { respond = resolve }))
  const key = 'view=batch_folders&section=history&scope=team&previews=7'
  const folders = [{ folder:'2026-11-25-wzj（1）', day:'2026-11-25', count:2 }]
  const now = Date.now()
  let clock = now
  context.mock.method(Date, 'now', () => clock)
  const initial = await newSession('first')
  entries.set('composition-archive:directory:v1:history', JSON.stringify({ viewer: 'wzj', checkedAt: now, data: { folders: [{ folder: 'old-private-folder' }] } }))
  assert.equal(initial.getArchiveQuerySnapshot(key).loaded, false)
  assert.equal(initial.folderQueryKey('history'), key)
  assert.equal(initial.folderQueryKey('history', 'wzj'), key)
  assert.equal(initial.folderQueryKey('history', 'zs'), key)
  const first = initial.readArchiveQuery(key)
  respond(Response.json({ folders, expires_at: new Date(now + 120000).toISOString() }))
  await first
  assert.doesNotMatch(fetch.mock.calls[0].arguments[0], /viewer=/)
  clock += 61000
  const reopened = await newSession('reopened')
  const read = reopened.readArchiveQuery(key)
  assert.deepEqual(reopened.getArchiveQuerySnapshot(key).data.folders, folders)
  respond(new Response(null, { status: 503 }))
  await read
  assert.deepEqual(reopened.getArchiveQuerySnapshot(key).data.folders, folders)
  const otherKey = 'view=batch_folders&section=history&scope=browser'
  const other = reopened.readArchiveQuery(otherKey)
  assert.equal(reopened.getArchiveQuerySnapshot(otherKey).loaded, false)
  respond(new Response(null, { status: 503 }))
  await other
  clock += 65000
  const later = await newSession('expired')
  const expired = later.readArchiveQuery(key)
  assert.equal(later.getArchiveQuerySnapshot(key).loaded, false)
  respond(new Response(null, { status: 401 }))
  await expired
  assert.equal(entries.has('composition-archive:directory:public:v3:history'), false)
})

test('expired thumbnails disappear and account changes remove permissions from disk and pending responses', async context => {
  const entries = mockStorage(context)
  const key = 'composition-archive:directory:public:v3:'
  const now = Date.now()
  let clock = now, respond
  context.mock.method(Date, 'now', () => clock)
  context.mock.method(globalThis, 'fetch', () => new Promise(resolve => { respond = resolve }))
  const app = await newSession('session-change')
  const history = app.folderQueryKey('history')
  entries.set('composition-archive:directory:public:v2:history', JSON.stringify({
    scope: 'team', checkedAt: now, data: { folders: [{ folder: 'old' }] },
  }))
  assert.equal(app.getArchiveQuerySnapshot(history).loaded, false)
  const folder = { day: '2026-12-24', count: 2, expiry_offsets_ms: [now + 500, 50000],
    preview_items: [500, 50500].map((offset, id) => ({ id, can_manage: true, expires_at: new Date(now + offset).toISOString() })) }
  const data = { folders: [folder], expires_at: new Date(now + 500).toISOString() }
  for (const section of ['history', 'trash']) {
    const read = app.readArchiveQuery(app.folderQueryKey(section))
    respond(Response.json(data))
    await read
    assert.ok(entries.has(key + section))
  }
  clock += 1000
  await app.readArchiveQuery(history)
  assert.deepEqual(app.getArchiveQuerySnapshot(history).data.folders[0].preview_items, [folder.preview_items[1]])
  const reload = await newSession('after-expiry')
  assert.deepEqual(reload.getArchiveQuerySnapshot(history).data.folders[0].preview_items, [folder.preview_items[1]])
  const stale = app.readArchiveQuery(history, true)
  app.clearArchiveQueries(true)
  respond(Response.json(data))
  await stale
  for (const section of ['history', 'trash']) assert.equal(entries.has(key + section), false)
  assert.equal(app.getArchiveQuerySnapshot(history).loaded, false)
})

test('prefetch shares one request with opening and a fresh workbench reload needs no directory request', async (context) => {
  const entries = mockStorage(context)
  let respond
  const fetch = context.mock.method(globalThis, 'fetch', () => new Promise(resolve => { respond = resolve }))
  const app = await newSession('prefetch')
  const key = app.folderQueryKey('history', 'wzj')
  const warm = app.warmArchiveHistory()
  assert.equal(app.readArchiveQuery(key), warm)
  const first = Date.now() + 3600000
  const folders = [{ username: 'zs', day: '2026-11-24', count: 1, expiry_offsets_ms: [first] }]
  respond(Response.json({ folders, expires_at: new Date(first).toISOString() }))
  await warm
  const next = await newSession('fresh')
  await next.warmArchiveHistory()
  await next.readArchiveQuery(key)
  assert.deepEqual(next.getArchiveQuerySnapshot(key).data.folders, folders)
  assert.equal(fetch.mock.callCount(), 1)
  next.invalidateArchiveQueries() // Download, restore, or trash with the panel closed.
  assert.equal(fetch.mock.callCount(), 2)
  assert.equal(entries.size, 1)
  assert.deepEqual(next.getArchiveQuerySnapshot(key).data.folders, folders)
  const pending = next.readArchiveQuery(key)
  next.clearArchiveQueries()
  respond(Response.json({ folders }))
  await pending
  assert.equal(entries.size, 0)
  assert.equal(next.getArchiveQuerySnapshot(key).loaded, false)
})

test('next-day offline search prunes individual expirations, retaining other users and batches during refresh', async (context) => {
  mockStorage(context)
  const start = Date.now(), day = 86400000
  let clock = start, respond
  context.mock.method(Date, 'now', () => clock)
  const fetch = context.mock.method(globalThis, 'fetch', () => new Promise(resolve => { respond = resolve }))
  const old = await newSession('monday')
  const key = old.folderQueryKey('history', 'wzj')
  const expires = start + day
  const folders = [
    { username: 'zs', day: '2026-11-24', count: 4, expiry_offsets_ms: [expires, 0, day, day] },
    { username: 'old', day: '2026-11-23', count: 1, expiry_offsets_ms: [expires] },
    { username: 'wzj', day: '2026-11-24', count: 1, expiry_offsets_ms: [start + 7 * day] },
  ]
  const first = old.warmArchiveHistory('wzj')
  respond(Response.json({ folders, expires_at: new Date(expires).toISOString() }))
  await first
  clock += day + 100
  const next = await newSession('next-day')
  const pending = next.warmArchiveHistory()
  assert.equal(next.readArchiveQuery(key), pending)
  const counts = app => app.getArchiveQuerySnapshot(key).data.folders.map(f => [f.username, f.count])
  assert.deepEqual(counts(next), [['zs', 2], ['wzj', 1]])
  clock += day
  assert.equal(next.readArchiveQuery(key), pending)
  assert.deepEqual(counts(next), [['zs', 1], ['wzj', 1]])
  respond(new Response(null, { status: 503 }))
  await pending
  assert.deepEqual(counts(next), [['zs', 1], ['wzj', 1]])
  const manual = next.readArchiveQuery(key, 'refresh')
  assert.match(fetch.mock.calls.at(-1).arguments[0], /refresh=true/)
  assert.deepEqual(counts(next), [['zs', 1], ['wzj', 1]])
  respond(new Response(null, { status: 503 }))
  await manual
  clock = start + 7 * day
  const expired = await newSession('next-week')
  assert.deepEqual(counts(expired), [])
})
