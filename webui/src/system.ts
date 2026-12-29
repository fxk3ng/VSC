// The system that VSC runs on, which every answer about the settings names, and the keys of the
// device that shows this page. Before the first answer it is taken for a Mac.
export type System = 'mac' | 'linux'
export const isLinux = (s?: System) => s === 'linux'
export const computer = (s?: System) => (isLinux(s) ? 'computer' : 'Mac')
export const files = (s?: System) => (isLinux(s) ? 'the file manager' : 'Finder')
export const UNDO_KEY = /mac|iphone|ipad/i.test(navigator.platform) ? '⌘Z' : 'Ctrl+Z'

// Set by the app window, which shows this same page.
export const inWindow = new URLSearchParams(location.search).has('window')
