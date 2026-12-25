import { useEffect, useState } from 'react'

const themeKey = 'space-station:theme'
let fallback = false

function readTheme() {
  try { return localStorage.getItem(themeKey) === 'dark' } catch { return fallback }
}

export function useGlassTheme(open = true) {
  const [dark, setDark] = useState(readTheme)
  useEffect(() => {
    if (!open) return
    const sync = () => setDark(readTheme())
    sync()
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [open])
  function toggleTheme() {
    fallback = !dark
    setDark(!dark)
    try { localStorage.setItem(themeKey, dark ? 'light' : 'dark') } catch { /* Session only. */ }
  }
  return { dark, toggleTheme }
}
