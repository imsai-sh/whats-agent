import { Component, type ReactNode } from 'react'

/**
 * 里面出错时只换掉这一块，不让整个界面变成白屏。
 * 最常见的是页面开着的时候发布了新版本，点开才下载的那部分代码已经换了名字，重新加载就好。
 */
export class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    if (!this.state.failed) return this.props.children
    return (
      <div className="placeholder" role="alert">
        <p>这里没能打开，可能是刚更新了版本。重新加载就好。</p>
        <button className="btn" onClick={() => location.reload()}>重新加载</button>
      </div>
    )
  }
}
