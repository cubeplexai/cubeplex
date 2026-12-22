import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './styles/globals.css'
import { App } from './App'
import { isQuickEntryLocation, QuickEntryApp } from './components/QuickEntryApp'

const rootEl = document.getElementById('root')
if (rootEl) {
  const quickEntryMode = isQuickEntryLocation()
  createRoot(rootEl).render(<StrictMode>{quickEntryMode ? <QuickEntryApp /> : <App />}</StrictMode>)
}
