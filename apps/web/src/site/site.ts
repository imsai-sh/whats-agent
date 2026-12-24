/** 官网上会动的部分：开场的演示、可以真滑的批准卡片、滚动浮现，还有下载时的说明。画面本身在 draw.ts */
import { AT, SCENES } from './story.ts'

const calm = matchMedia('(prefers-reduced-motion: reduce)').matches
const $ = <T extends HTMLElement>(q: string, from: ParentNode = document) => from.querySelector<T>(q)!
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

// ---------- 开场演示 ----------

const LAST = SCENES.length - 1

const stage = $('.stage')
const typing = $('.typing', stage)
const typed = $('.typed', stage)
// data-at="3" 从第 3 幕开始出现，"3-9" 到第 9 幕消失
const cues = [...stage.querySelectorAll<HTMLElement>('[data-at]')].map((el) => {
  const [from = 0, to = Infinity] = el.dataset.at!.split('-').map(Number)
  return { el, from, to }
})

function show(scene: number) {
  for (const { el, from, to } of cues) el.classList.toggle('on', scene >= from && scene < to)
}

async function type() {
  typing.classList.add('on')
  for (const ch of typed.dataset.text!) {
    typed.textContent += ch
    await wait(ch === ' ' ? 25 : 45)
  }
  await wait(250)
  typing.classList.remove('on')
  typed.textContent = ''
}

let visible = true
new IntersectionObserver(([e]) => (visible = e!.isIntersecting)).observe(stage)

async function play() {
  for (;;) {
    for (let i = 0; i <= LAST; i++) {
      // 滚走了就停在这一幕，回来接着演
      while (!visible) await wait(300)
      show(i)
      await (i === AT.typing ? type() : wait(SCENES[i]!))
    }
    stage.classList.add('reset')
    await wait(450)
    show(0)
    await wait(300)
    stage.classList.remove('reset')
  }
}
if (calm) show(LAST)
else void play()

// ---------- 可以真滑的批准卡片 ----------

const card = $('.approve')
const slider = $('.slider', card)
const range = $<HTMLInputElement>('input', slider)
const place = (p: number) => {
  range.value = String(p)
  slider.style.setProperty('--p', String(p / 100))
}
new ResizeObserver(() => slider.style.setProperty('--w', `${slider.clientWidth}px`)).observe(slider)
range.addEventListener('input', () => place(range.valueAsNumber))
const chosen = $('.chosen', card)
/** 选好了，卡片换成结果 */
function choose(label: string, denied = false) {
  $('span', chosen).textContent = `你选择了「${label}」`
  card.classList.toggle('denied', denied)
  card.classList.add('approved')
}
range.addEventListener('change', () => {
  if (range.valueAsNumber > 88) return choose('允许')
  // 没滑到头，弹回去
  const back = () => {
    const p = range.valueAsNumber
    place(calm || p < 2 ? 0 : p * 0.8)
    if (range.valueAsNumber) requestAnimationFrame(back)
  }
  back()
})
for (const b of card.querySelectorAll<HTMLButtonElement>('.picks button')) b.addEventListener('click', () => choose(b.textContent!, b.classList.contains('no')))
$('button', chosen).addEventListener('click', () => {
  card.classList.remove('approved', 'denied')
  place(0)
})

// ---------- 小时钟、滚动浮现 ----------

const clock = $('.clock')
let seconds = 128
setInterval(() => {
  seconds++
  clock.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}, 1000)

if (!calm) {
  const seen = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue
      e.target.classList.add('in')
      seen.unobserve(e.target)
    }
  }, { rootMargin: '0px 0px -8%' })
  for (const el of document.querySelectorAll('h2, .lead, .tile, .how, .safe dl, .app-icon')) {
    el.classList.add('rise')
    seen.observe(el)
  }
}

// ---------- 下载 Mac 版 ----------

// 只有 Apple 芯片版。点了下载才说，平时不占地方
for (const link of document.querySelectorAll<HTMLAnchorElement>('a[href="/download/mac"]')) {
  // 安装包可能在 GitHub 上。打不开时这一页还在，能换备用下载
  link.target = '_blank'
  link.addEventListener('click', async () => {
    if (document.querySelector('.downloading')) return
    const tip = document.createElement('small')
    tip.className = 'downloading'
    tip.textContent = '正在下载，适用于 Apple 芯片的 Mac。'
    link.parentElement!.after(tip)
    const release = await fetch('/download/latest.json').then((r) => r.json()).catch(() => undefined)
    if (!release?.files?.some((f: { platform: string; url?: string }) => f.platform.startsWith('mac-') && f.url)) return
    const backup = document.createElement('a')
    backup.href = '/download/mac?backup'
    backup.textContent = '下载慢？换备用下载'
    tip.append(backup)
  })
}
