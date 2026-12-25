import { useEffect, useState } from 'react'
import { Star } from 'lucide-react'
import type { Group } from '../naming'
import { deleteNamingProduct, fetchNamingProducts, saveNamingProduct, type NamingProductPreset } from '../namingRules'

type Product = Pick<Group, 'product' | 'id'>
export default function ProductCatalogStrip({ draft, previous, onChoose }: {
  draft: Product; previous?: Product; onChoose: (product: Product) => void
}) {
  const [products, setProducts] = useState<NamingProductPreset[]>([])
  const [waiting, setWaiting] = useState(true)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState('')
  useEffect(() => {
    let active = true
    fetchNamingProducts().then(items => { if (active) setProducts(items) })
      .catch(() => { if (active) setError('常用商品暂时无法加载') })
      .finally(() => { if (active) setWaiting(false) })
    return () => { active = false }
  }, [])
  const last = !draft.product && !draft.id && previous && !products.some(item =>
    item.product.toLowerCase() === previous.product.toLowerCase() && item.product_id === previous.id) ? previous : undefined

  async function modify(action: () => Promise<void>) {
    setError('')
    setSaved('')
    setWaiting(true)
    try { await action() }
    catch (err) { setError(err instanceof Error ? err.message : '无法更新常用商品') }
    finally { setWaiting(false) }
  }
  function save({ product, id }: Product, using = false) {
    void modify(async () => {
      const item = await saveNamingProduct(product, id)
      setProducts(old => [item, ...old.filter(p => p.id !== item.id)])
      if (!using) setSaved('已收藏「' + item.product + '」')
    })
  }
  function remove(item: NamingProductPreset) {
    if (!window.confirm('从团队常用商品移除「' + item.product + ' · ' + item.product_id + '」？')) return
    void modify(async () => {
      await deleteNamingProduct(item.id)
      setProducts(old => old.filter(p => p.id !== item.id))
    })
  }
  return <div className="nm-catalog">
    <div className="nm-section">
      <strong><Star size={14}/> 团队常用商品</strong>
      <button type="button" className="nm-plain" disabled={waiting || !(last || (draft.product && draft.id))}
        onClick={() => save(last ?? draft)}>{last ? '+ 收藏上一组商品' : '+ 收藏当前商品'}</button>
    </div>
    {!!products.length && <div className="nm-presets">
      {products.map(item => <span key={item.id}>
        <button type="button" disabled={waiting} title={item.product + ' · ' + item.product_id} onClick={() => {
          const chosen = { product: item.product, id: item.product_id }
          onChoose(chosen)
          save(chosen, true)
        }}>{item.product} · {item.product_id}</button>
        <button type="button" disabled={waiting} aria-label={'移除收藏 ' + item.product} onClick={() => remove(item)}>×</button>
      </span>)}
    </div>}
    {error && <small role="alert">{error}</small>}
    {saved && <small role="status">{saved}</small>}
  </div>
}
