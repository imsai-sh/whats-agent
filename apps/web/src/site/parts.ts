/** 画界面时到处要用的小零件 */
import { PATHS, type IconName } from '../lib/icons.ts'

export const icon = (name: IconName) => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="${PATHS[name]}" /></svg>`

/** iPhone 状态栏右边：信号、Wi-Fi、电量 */
export const STATUS = `<span class="signal"><svg viewBox="0 0 17 12"><path d="M0 8h3v4H0zM4.5 5.5h3V12h-3zM9 3h3v9H9zM13.5 0h3v12h-3z" /></svg><svg viewBox="0 0 16 12" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M1.5 4.6a9.2 9.2 0 0 1 13 0M4.3 7.4a5.2 5.2 0 0 1 7.4 0" /><path d="M8 10.3h.01" stroke-width="2.8" stroke-linecap="round" /></svg><svg viewBox="0 0 26 12"><rect x=".5" y=".5" width="22" height="11" rx="3.5" fill="none" stroke="currentColor" opacity=".4" /><rect x="2" y="2" width="19" height="8" rx="2.2" /><path d="M24 4v4c.8-.3 1.3-1 1.3-2s-.5-1.7-1.3-2" opacity=".5" /></svg></span>`
