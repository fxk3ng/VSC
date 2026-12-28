import { Component, type ReactNode } from 'react'
import { Btn } from './ui'

// If a view breaks, the rest of the page stays, and the sound does anyway. `of`: another
// one gets a new chance.
export default class Crash extends Component<{ of: string; children: ReactNode }, { error: Error | null; of: string }> {
  state = { error: null as Error | null, of: this.props.of }
  static getDerivedStateFromError = (error: Error) => ({ error })
  static getDerivedStateFromProps = (p: { of: string }, s: { of: string }) => (p.of === s.of ? null : { error: null, of: p.of })
  render() {
    if (!this.state.error) return this.props.children
    return (
      <div className="note bad" role="alert"><b>This view has stopped working.</b> The sound goes on, and your settings are safe.{' '}
        <Btn look="small" onClick={() => location.reload()}>Load the page again</Btn>
        <details><summary>What went wrong</summary><code>{this.state.error.message}</code></details>
      </div>
    )
  }
}
