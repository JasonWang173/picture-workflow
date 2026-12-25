import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './styles.css'
import './loginScreen.css'
import './idleHistoryWall.css'
import './naming.css'
import './templateStudio.css'
import App from './App'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
