import { createRoot } from 'react-dom/client'
import { App } from './App.tsx'
import { Boundary } from './components/Boundary.tsx'
import { desktop, glass } from './lib/desktop.ts'
import { applyTheme, getTheme } from './lib/view.ts'
import './styles.css'

applyTheme(getTheme())
if (desktop?.platform === 'darwin') document.documentElement.classList.add('mac')
if (glass) document.documentElement.classList.add('glass')
createRoot(document.getElementById('root')!).render(<Boundary><App /></Boundary>)
