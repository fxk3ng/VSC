import { useSyncExternalStore } from 'react'

// A page for a finger. data-touch: larger things to grab, and what is not one scrolls the page.
// data-phone, set by Zoom.tsx: also narrow, one thing below the other.
export const TOUCH = window.matchMedia('(pointer: coarse)').matches
document.documentElement.toggleAttribute('data-touch', TOUCH)
export const PHONE = 600                                                 // px, at most

const watch = (f: () => void) => { window.addEventListener('resize', f); return () => window.removeEventListener('resize', f) }
export const usePhone = () => useSyncExternalStore(watch, () => document.documentElement.hasAttribute('data-phone'))

// The app for Android shows one view at a time, under a bar of its own: /?app=eq
export const inApp = new URLSearchParams(window.location.search).get('app')
