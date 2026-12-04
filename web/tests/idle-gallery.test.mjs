import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'rolldown'
const result = await build({ input: fileURLToPath(new URL('../src/idleGallery.ts', import.meta.url)), write: false, platform: 'node', output: { format: 'esm' } })
const code = result.output.find(x => x.type === 'chunk').code
const { validGalleryPage, galleryReminder, advanceGalleryTiles, rotateGalleryTiles, GalleryFeed, galleryLayout, galleryPhotoSize, galleryOrientations, refreshGallery } = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
const item = index => { const id = index.toString(16).padStart(32, '0'); return { id, name: `image-${index}`, expires_at: Date.now()+600000, url: `/api/idle-gallery/${id}/image`, thumb_url: `/api/idle-gallery/${id}/preview` } }
const page = (items, next_offset = null) => ({ items, total: 1000, next_offset, version: 'v1', day: '2026-12-02', today: '2026-12-03', refresh_at: '2099-12-04T00:00:00+08:00' })

test('unchanged wall versions preserve the same page; changed and midnight versions fetch only metadata', async context => {
  const previous = { ...page([item(1)]), sync_version: 'a'.repeat(16) }
  let version = previous.sync_version
  const fetch = context.mock.method(globalThis, 'fetch', async url => {
    if (url === '/api/idle-gallery/version') return Response.json({ version, refresh_at: previous.refresh_at })
    assert.equal(url, '/api/idle-gallery?offset=0&limit=36')
    return Response.json({ ...page([item(2)]), sync_version: version })
  })
  const signal = new AbortController().signal
  assert.equal(await refreshGallery(previous, signal), previous)
  assert.equal(await refreshGallery(previous, signal), previous)
  assert.equal(fetch.mock.callCount(), 2)
  version = 'b'.repeat(16)
  const updated = await refreshGallery(previous, signal)
  assert.equal(updated.sync_version, version)
  assert.equal(updated.items[0].id, item(2).id)
  assert.equal(fetch.mock.callCount(), 4)
  await refreshGallery({ ...updated, refresh_at: '2000-01-01T00:00:00+08:00' }, signal)
  assert.equal(fetch.mock.callCount(), 6)
  const abort = new AbortController()
  abort.abort()
  await assert.rejects(refreshGallery(updated, abort.signal), { name: 'AbortError' })
  assert.equal(fetch.mock.callCount(), 6)
})

test('reminder matches yesterday and honestly labels older fallback dates', () => {
  assert.equal(galleryReminder(page([])), '昨天做过啦，别做重咯！')
  assert.equal(galleryReminder({ day: '2026-11-30', today: '2026-12-03' }), '2026-11-30 做过啦，别做重咯！')
  assert.equal(galleryReminder({ day: '2026-12-31', today: '2027-01-01' }), '昨天做过啦，别做重咯！')
  assert.equal(galleryReminder({ day: null, today: '' }), '今天的好作品，从这里开始。')
})

test('cached metadata rejects expired records and non-gallery image URLs', () => {
  const valid = item(1)
  const expired = { ...item(2), expires_at: 0 }
  const external = { ...item(3), url: 'https://example.com/file' }
  assert.deepEqual(validGalleryPage(page([valid, expired, external])).items, [valid])
})

test('opposite column recycling preserves visible DOM identities with a fixed size', () => {
  const tiles = [1,2,3,4].map(item)
  const next = item(5)
  const up = advanceGalleryTiles(tiles, next, false)
  const down = advanceGalleryTiles(tiles, next, true)
  assert.equal(up.length, 4)
  assert.equal(up[0], tiles[1])
  assert.equal(down[1], tiles[0])
  assert.equal(down.length, 4)
})

test('slow preview fallback loops decoded tiles in either direction without losing identities or growing memory', () => {
  const original = [1,2,3,4].map(index => ({ ...item(index), key:index, src:`blob:${index}` }))
  for (const down of [false, true]) {
    let tiles = original
    for (let step=0; step<100; step++) {
      tiles = rotateGalleryTiles(tiles, down)
      assert.equal(tiles.length, original.length)
      assert.equal(new Set(tiles.map(tile => tile.key)).size, original.length)
      assert.ok(tiles.every(tile => original.includes(tile)))
    }
    assert.deepEqual(tiles, original)
    const next = { ...item(5), key:5, src:'blob:5' }
    tiles = advanceGalleryTiles(tiles, next, down)
    assert.equal(tiles.length, original.length)
    assert.ok(tiles.includes(next))
  }
  assert.deepEqual(original.map(tile => tile.key),[1,2,3,4])
  assert.deepEqual(rotateGalleryTiles([], false),[])
})

test('compact layout covers the viewport for landscape posters and bounds mounted photos', () => {
  for (const orientation of ['landscape','portrait']) for (const width of [320, 390, 540, 880, 1200]) for (const height of [520, 900, 1300]) {
    const layout = galleryLayout(width, height, orientation)
    assert.ok(layout.slots * (layout.tileHeight + layout.gap) >= layout.planeHeight + layout.tileHeight + layout.gap)
    assert.ok(layout.slots * layout.columns <= 96)
    assert.ok(layout.columns >= 2 && layout.columns <= 6)
  }
  assert.equal(galleryLayout(880, 900).columns, 4)
  assert.equal(galleryLayout(880, 900, 'portrait').columns, 5)
  assert.equal(galleryLayout(330, 520).columns, 2)
})

test('whole portrait, landscape, square and panoramic photos fit the same slot without stretching or clipping', () => {
  for (const orientation of ['landscape','portrait']) for (const [width, height] of [[1080,1920],[1280,720],[1000,1000],[4000,1000],[400,2000]]) {
    const size=galleryPhotoSize(width,height,orientation)
    const w=parseFloat(size.width), h=parseFloat(size.height)
    assert.ok(w > 0 && w <= 100 && h > 0 && h <= 100)
    const ratio=orientation==='portrait'?1080/1920:1280/720
    assert.ok(Math.abs(w/h*ratio - width/height) < 1e-9)
    assert.ok(w === 100 || h === 100)
  }
})

test('rotation includes only known available orientations, starting with landscape', () => {
  assert.deepEqual(galleryOrientations(page([])),[])
  assert.deepEqual(galleryOrientations({...page([]),orientations:{landscape:4,portrait:3,unknown:10}}),['landscape','portrait'])
  assert.deepEqual(galleryOrientations({...page([]),orientations:{landscape:0,portrait:3,unknown:10}}),['portrait'])
  assert.deepEqual(galleryOrientations({...page([]),orientations:{landscape:4,portrait:0,unknown:0}}),['landscape'])
})

test('orientation feeds request independent filtered pages and reject wrong actual image proportions', async () => {
  const oldFetch=globalThis.fetch, oldImage=globalThis.Image
  const calls=[];let portrait=false
  globalThis.Image=class { get naturalWidth(){return portrait?540:960} get naturalHeight(){return portrait?960:540} async decode() {} }
  globalThis.fetch=async url=>{calls.push(url);return url.includes('?')?{ok:true,json:async()=>page([item(2)])}:{ok:true,blob:async()=>new Blob(['photo'])}}
  const feed=new GalleryFeed(page([item(1)]),'landscape'), signal=new AbortController().signal
  try {
    assert.equal((await feed.next(signal)).id,item(2).id)
    assert.ok(calls[0].includes('&orientation=landscape'))
    assert.ok(!calls.some(url=>url.includes(item(1).id)))
    portrait=true
    await assert.rejects(feed.next(signal), /orientation changed/)
  } finally {feed.close();globalThis.fetch=oldFetch;globalThis.Image=oldImage}
})

test('near-square portrait stays in its original category when the display copy rounds to square pixels', async () => {
  const oldFetch=globalThis.fetch, oldImage=globalThis.Image
  globalThis.Image=class { naturalWidth=960; naturalHeight=960; async decode() {} }
  globalThis.fetch=async url=>url.includes('?')?{ok:true,json:async()=>page([{...item(2),width:2801,height:2802,orientation:'portrait'}])}:{ok:true,blob:async()=>new Blob(['photo'])}
  const feed=new GalleryFeed(page([]),'portrait')
  try { assert.equal((await feed.next(new AbortController().signal)).id,item(2).id) }
  finally {feed.close();globalThis.fetch=oldFetch;globalThis.Image=oldImage}
})

test('feed traverses pages, loops and releases blobs; abort stops queued work', async () => {
  const oldFetch = globalThis.fetch, oldImage = globalThis.Image
  const requests = []
  globalThis.Image = class { naturalWidth=540; naturalHeight=960; async decode() {} }
  globalThis.fetch = async (url, options) => {
    options.signal.throwIfAborted()
    requests.push(url)
    if (url.includes('offset=1')) return { ok: true, json: async () => page([item(2)], null) }
    if (url.includes('offset=0')) return { ok: true, json: async () => page([item(1)], 1) }
    return { ok: true, blob: async () => new Blob(['preview']) }
  }
  try {
    const feed = new GalleryFeed(page([item(1)], 1)), controller = new AbortController()
    const first = await feed.next(controller.signal)
    assert.deepEqual([first.width, first.height], [540, 960])
    const second = await feed.next(controller.signal)
    const third = await feed.next(controller.signal)
    assert.deepEqual([first.id, second.id, third.id], [item(1).id, item(2).id, item(1).id])
    feed.release(first.src)
    await assert.rejects(oldFetch(first.src))
    const count = requests.length
    controller.abort()
    await assert.rejects(feed.next(controller.signal), { name: 'AbortError' })
    assert.equal(requests.length, count)
    feed.close()
    await assert.rejects(oldFetch(second.src))
  } finally { globalThis.fetch = oldFetch; globalThis.Image = oldImage }
})

test('a cold image reuses a bounded decoded source, then retries it without dropping it from rotation', async () => {
  const oldFetch=globalThis.fetch, oldImage=globalThis.Image, oldNow=Date.now
  let now=oldNow(), ready=false; const calls=[]
  Date.now=()=>now
  globalThis.Image=class { naturalWidth=960; naturalHeight=540; async decode() {} }
  globalThis.fetch=async url=>{calls.push(url);return {ok:!url.includes(item(2).id)||ready,blob:async()=>new Blob(['picture'])}}
  const feed=new GalleryFeed(page([item(1),item(2),item(3)])), control=new AbortController()
  try {
    const first=await feed.next(control.signal)
    const fallback=await feed.next(control.signal)
    assert.equal(fallback.id,first.id)
    const count=calls.length
    await feed.next(control.signal)
    assert.equal(calls.length,count)
    ready=true;now+=3100
    assert.equal((await feed.next(control.signal)).id,item(2).id)
    assert.equal((await feed.next(control.signal)).id,item(3).id)
    feed.release(first.src)
    assert.equal((await oldFetch(fallback.src)).ok,true)
    feed.close()
    await assert.rejects(oldFetch(fallback.src))
  } finally {feed.close();globalThis.fetch=oldFetch;globalThis.Image=oldImage;Date.now=oldNow}
})

test('a corrupt HTTP-success preview is never reused as the offline fallback', async () => {
  const oldFetch=globalThis.fetch, oldImage=globalThis.Image
  let decoding=0, offline=false
  globalThis.Image=class { naturalWidth=960; naturalHeight=540; async decode(){ if(++decoding===2) throw new Error('corrupt preview') } }
  globalThis.fetch=async()=>({ok:!offline,blob:async()=>new Blob(['picture'])})
  const feed=new GalleryFeed(page([item(1),item(2),item(3)])),signal=new AbortController().signal
  try {
    const first=await feed.next(signal)
    await assert.rejects(feed.next(signal),/corrupt preview/)
    offline=true
    assert.equal((await feed.next(signal)).id,first.id)
    assert.equal((await feed.next(signal)).id,first.id)
  } finally {feed.close();globalThis.fetch=oldFetch;globalThis.Image=oldImage}
})

test('a preview expiring during decoding is released and cannot enter the wall', async () => {
  const oldFetch=globalThis.fetch, oldImage=globalThis.Image, oldNow=Date.now
  let now=oldNow();Date.now=()=>now
  let url
  globalThis.Image=class { naturalWidth=960; naturalHeight=540; set src(value){url=value} async decode(){now+=2000} }
  globalThis.fetch=async()=>({ok:true,blob:async()=>new Blob(['picture'])})
  const feed=new GalleryFeed(page([{...item(1),expires_at:now+1000}]))
  try {
    await assert.rejects(feed.next(new AbortController().signal),/expired/)
    await assert.rejects(oldFetch(url))
  } finally {feed.close();globalThis.fetch=oldFetch;globalThis.Image=oldImage;Date.now=oldNow}
})
