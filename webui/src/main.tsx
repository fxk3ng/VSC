import React from 'react'
import ReactDOM from 'react-dom/client'
import '@fontsource/barlow-semi-condensed/latin-400.css'
import '@fontsource/barlow-semi-condensed/latin-500.css'
import '@fontsource/barlow-semi-condensed/latin-600.css'
import '@fontsource/barlow-semi-condensed/latin-700.css'
import './ui.css'
import App from './App'
import Crash from './Crash'

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <Crash of="page"><App /></Crash>
  </React.StrictMode>,
)
