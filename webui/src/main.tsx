import React from 'react'
import ReactDOM from 'react-dom/client'
import '@fontsource/barlow-semi-condensed/latin-400.css'
import '@fontsource/barlow-semi-condensed/latin-500.css'
import '@fontsource/barlow-semi-condensed/latin-600.css'
import '@fontsource/barlow-semi-condensed/latin-700.css'
import './ui.css'
import Crash from './Crash'

// The panel of the icon in the menu bar is a page of its own (Menu.tsx).
const page = new URLSearchParams(location.search).has('menu') ? import('./Menu') : import('./App')
page.then(({ default: Page }) => ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <Crash of="page"><Page /></Crash>
  </React.StrictMode>,
))
