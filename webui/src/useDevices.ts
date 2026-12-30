import { useRef, useState } from 'react'
import { get, post } from './api'
import { keep, usePoll } from './usePoll'
import { Own, useNews } from './sync'
import { type System } from './system'

// The devices and what is set for all of the sound: format, monitor, protection and
// what is allowed to other devices.

export type InputDevice = { name: string; uid: string; inputChannels: number }
export type Device = { name: string; uid: string; channels: number; isAggregate: boolean; channelNames?: string[] }
export type Monitor = { mono: boolean; dim: boolean; mute: boolean }
export type Feedback = { enabled: boolean; active: boolean; frequency: number; reductionDb: number }
export type Audio = { sampleRate: number; bufferSize: number; sampleRates: number[]; bufferSizes: number[] }
export type Remote = { remote: boolean; ip: string; port: number; urls: string[]; local?: boolean; notice?: string; version?: string; autoProfiles?: boolean; platform?: System; name?: string }

const NO_AUDIO: Audio = { sampleRate: 0, bufferSize: 0, sampleRates: [], bufferSizes: [] }

// Mono, Dim and Mute of the output.
export function useMonitor(report: (x: unknown) => void) {
  const [monitor, setMonitor] = useState<Monitor>({ mono: false, dim: false, mute: false }), [own] = useState(() => new Own())
  useNews<Monitor>('monitor', '/api/monitor', own, (d) => setMonitor(keep(d)))
  const load = () => { get('/api/monitor').then(setMonitor).catch(() => {}) }
  // Shown at once; the answer corrects it. If there is none, it goes back.
  const setMonitorFlag = (patch: Partial<Monitor>) => {
    const was = monitor
    setMonitor((m) => ({ ...m, ...patch }))
    own.run(post<Monitor>('/api/monitor', patch)).then(({ error, ...d }) => (error ? report(error) : setMonitor((m) => ({ ...m, ...d }))), (x) => { setMonitor(was); report(x) })
  }
  return { monitor, setMonitorFlag, load }
}

// onInput: another microphone is in use, with other channels.
export function useDevices(watchMic: boolean, report: (x: unknown) => void, onInput: () => void, ownSettings: Own) {
  const [devices, setDevices] = useState<Device[]>([])
  const [output, setOutput] = useState('')
  const [switching, setSwitching] = useState(false)
  const [inputDevices, setInputDevices] = useState<InputDevice[]>([])
  const [inputUid, setInputUid] = useState('')                       // '' = off
  const [inputSwitching, setInputSwitching] = useState(false)
  const [audio, setAudio] = useState<Audio>(NO_AUDIO)
  const [remote, setRemote] = useState<Remote>({ remote: false, ip: '', port: 8777, urls: [], autoProfiles: true })
  const { monitor, setMonitorFlag, load: loadMonitor } = useMonitor(report)
  const [feedback, setFeedback] = useState<Feedback>({ enabled: true, active: false, frequency: 0, reductionDb: 0 })
  const [mic, setMic] = useState<{ on: boolean; blocked: boolean[] }>({ on: false, blocked: [] })
  const idle = !switching && !inputSwitching

  // Devices come and go by themselves, and other programs change the sample rate: the
  // page follows the engine. An answer from before a change made here is dropped.
  usePoll<{ devices?: Device[]; current?: string }>('/api/output-devices', 2000, !switching,
    (d) => { setDevices(keep(d.devices ?? [])); setOutput(d.current ?? '') }, 'output')
  usePoll<{ devices?: InputDevice[]; current?: string }>('/api/input-devices', 2000, idle,
    (d) => { setInputDevices(keep(d.devices ?? [])); setInputUid(d.current ?? '') }, 'input')
  usePoll<Partial<Audio>>('/api/audio-settings', 2000, !switching, (d) => setAudio(keep({ ...NO_AUDIO, ...d })), 'output')
  // The engine ends listening to the microphone by itself when a device changes.
  usePoll<{ on?: boolean; blocked?: boolean[] }>('/api/mic-monitor', 1000, watchMic, (d) => setMic(keep({ on: !!d.on, blocked: d.blocked ?? [] })), 'input')
  // Quick, so that a howl warning appears promptly.
  const asked = useRef(0)                                             // switching it just now is newer than an answer on its way
  usePoll<Feedback>('/api/feedback', 700, true, (d) => { if (!asked.current) setFeedback(keep(d)) })

  const load = () => {
    loadMonitor()
    return get('/api/settings').then((d) => { setRemote(d); return d })
  }

  const selectOutput = async (uid: string) => {
    setSwitching(true)
    try {
      const d = await post('/api/output-device', { uid })
      setOutput(d.current ?? uid)
      if (d.error) report(d.error)
    } catch (x) { report(x) } finally { setSwitching(false) }
  }
  const selectInput = async (uid: string) => {
    setInputSwitching(true)
    try {
      const d = await post('/api/input-device', { uid: uid || 'none' })
      setInputUid(d.current ?? '')
      if (d.error) report(d.error)
      onInput()
    } catch (x) { report(x) } finally { setInputSwitching(false) }
  }
  const applyAudio = async (patch: Partial<Pick<Audio, 'sampleRate' | 'bufferSize'>>) => {
    const next = { sampleRate: audio.sampleRate, bufferSize: audio.bufferSize, ...patch }
    setAudio((a) => ({ ...a, ...next })); setSwitching(true)
    try {
      const { error, ...d } = await post<Audio>('/api/audio-settings', next)
      if (d.sampleRates) setAudio(d as Audio)
      if (error) report(error)
    } catch (x) { report(x) } finally { setSwitching(false) }
  }

  const setFeedbackProtect = (enabled: boolean) => {
    setFeedback((f) => ({ ...f, enabled })); asked.current++
    post<Feedback>('/api/feedback', { enabled }).then(({ error, ...d }) => (error ? report(error) : setFeedback((f) => ({ ...f, ...d }))), report).finally(() => { asked.current-- })
  }
  const setMicMonitor = (on: boolean) => {
    post('/api/mic-monitor', { on }).then((d) => { setMic({ on: !!d.on, blocked: d.blocked ?? [] }); if (d.error) report(d.error) }, report)
  }
  const setting = (path: string, body: object, shown: Partial<Remote> = {}) => {
    const was = remote
    setRemote((r) => ({ ...r, ...shown }))
    ownSettings.run(post<Remote>(`/api/settings/${path}`, body)).then(({ error, ...d }) => { if (error) { setRemote(was); report(error) } else setRemote((r) => ({ ...r, ...d })) }, (x) => { setRemote(was); report(x) })
  }

  return {
    devices, output, setOutput, switching, setSwitching, inputDevices, inputUid, inputSwitching, audio, remote, setRemote, monitor, feedback, mic, load,
    selectOutput, selectInput, applyAudio, setMonitorFlag, setFeedbackProtect, setMicMonitor,
    setAutoProfiles: (on: boolean) => setting('autoprofiles', { enabled: on }, { autoProfiles: on }),
    setRemoteAccess: (on: boolean) => setting('remote', { remote: on }, { remote: on }),
    newPairingToken: () => setting('remote', { newToken: true }),
  }
}
