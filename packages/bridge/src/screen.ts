import { execFile } from 'node:child_process'
import { sleep } from './im.ts'

/** 有的窗口在后台操作不了，要切到前面几秒。只在主人停手时借，用完切回他原来的 App。只用于 Mac */

export interface Screen {
  /** 在最前面的 App 的 bundle id */
  front(): Promise<string | undefined>
  /** 主人多少秒没碰键盘鼠标了 */
  idle(): Promise<number>
  bring(bundle: string): Promise<unknown>
  /** 默认浏览器的 bundle id */
  browser(): Promise<string | undefined>
  /** 用这个浏览器打开网址。behind：不切到前面 */
  open(url: string, bundle: string, behind: boolean): Promise<unknown>
}

const out = (file: string, args: string[]) =>
  new Promise<string>((resolve) => execFile(file, args, { timeout: 5000 }, (_e, stdout) => resolve(stdout)))

/**
 * 点击、移动、拖动、按键、滚动，离最近一次过了几秒。
 * 不能用系统的 HIDIdleTime：Orca 替人按键点击也会把它清零，会把自己当成主人
 */
const IDLE = `ObjC.import('CoreGraphics'); Math.min(...[1, 3, 5, 6, 10, 12, 22].map((t) => $.CGEventSourceSecondsSinceLastEventType(0, t)))`

const BROWSER = `ObjC.import('AppKit'); $.NSBundle.bundleWithURL($.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.URLWithString('https://example.com'))).bundleIdentifier.js`

export const screen: Screen = {
  front: async () => /bundleID="([^"]+)"/.exec(await out('/usr/bin/lsappinfo', ['info', (await out('/usr/bin/lsappinfo', ['front'])).trim()]))?.[1],
  // 读不到就当他正在用
  idle: async () => Number((await out('/usr/bin/osascript', ['-l', 'JavaScript', '-e', IDLE])).trim() || 0),
  bring: (bundle) => out('/usr/bin/open', ['-b', bundle]),
  browser: async () => (await out('/usr/bin/osascript', ['-l', 'JavaScript', '-e', BROWSER])).trim() || undefined,
  open: (url, bundle, behind) => out('/usr/bin/open', [...(behind ? ['-g'] : []), '-b', bundle, url]),
}

/** 停手这么久才借。他正看着这个 App 时要更久，免得抢了他手里的活 */
const PAUSE = 2
const PAUSE_IN_APP = 20
const PATIENCE = 60_000

export interface BorrowOptions {
  /** 停手多少秒才借 */
  pause?: number
  /** 主人一回来就停下还给他。几秒钟就能做完的不用 */
  yields?: boolean
  patience?: number
}

export async function borrow<T>(bundle: string, s: Screen, outer: AbortSignal, work: (signal: AbortSignal) => Promise<T>, { pause = PAUSE, yields = false, patience = PATIENCE }: BorrowOptions = {}): Promise<T> {
  const back = new AbortController()
  const signal = AbortSignal.any([outer, back.signal])
  for (const until = Date.now() + patience; ; await sleep(250, signal)) {
    if ((await s.idle()) >= ((await s.front()) === bundle ? Math.max(PAUSE_IN_APP, pause) : pause)) break
    if (Date.now() >= until) throw new Error('你一直在用电脑，没有打断你')
  }
  const before = await s.front()
  const watch = yields ? setInterval(() => void s.idle().then((sec) => sec < 1.5 && back.abort(new Error('你回来用电脑了，先停下'))), 1000) : undefined
  try {
    await s.bring(bundle)
    for (let n = 0; n < 20 && (await s.front()) !== bundle; n++) await sleep(100, signal)
    return await work(signal)
  } catch (e) {
    throw back.signal.aborted ? back.signal.reason : e
  } finally {
    clearInterval(watch)
    // 他自己已经切走了就不动
    if (before && before !== bundle && (await s.front()) === bundle) await s.bring(before)
  }
}
