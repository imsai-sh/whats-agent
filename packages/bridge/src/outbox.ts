import { readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { redact } from '@agent-im/protocol'
import { inside } from './paths.ts'

/** Agent 在回答里写明要发哪些文件，由我们取出来发到会话里 */

export const MAX_FILES = 10
const MAX_FILE = 20 * 1024 * 1024

export interface OutFile {
  path: string
  name: string
  mime: string
  data: Buffer
  /** 在它自己的文件夹里，而且不是硬链接到别处的 */
  own: boolean
  /** 里面有看起来像密钥的内容，或者从名字看就是放密钥的 */
  secret: boolean
}

/** 单独一行的 [[发文件: 路径]]。有的 Agent 习惯用 Markdown 图片，指向本机的也认 */
const MARK = /^[ \t]*(?:[-*>][ \t]+)?`?\[\[发文件[:：][ \t]*(.+?)[ \t]*\]\]`?[ \t]*$/gm
const IMAGE = /!\[[^\]\n]*\]\((?:<([^>\n]+)>|((?!https?:|data:)[^)\s]+))\)/g

/** 把要发的文件从回答里摘出来。没发成的说明原因，让主人知道 */
export async function collect(answer: string, cwd: string): Promise<{ text: string; files: OutFile[]; problems: string[] }> {
  const wanted: string[] = []
  // 代码块里的是在举例，不是真的要发
  const text = answer
    .split(/(```[\s\S]*?(?:```|$))/)
    .map((part, i) => {
      if (i % 2) return part
      const take = (path: string) => (wanted.push(path), '')
      return part.replace(MARK, (_, path: string) => take(path)).replace(IMAGE, (_, a?: string, b?: string) => take(a ?? b!))
    })
    .join('')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  const files: OutFile[] = []
  const problems: string[] = []
  for (const raw of new Set(wanted)) {
    const name = basename(raw)
    if (files.length === MAX_FILES) {
      problems.push(`一次最多发 ${MAX_FILES} 个文件，剩下的没有发`)
      break
    }
    try {
      const path = await realpath(locate(raw, cwd))
      const info = await stat(path)
      if (!info.isFile()) problems.push(`「${name}」不是文件，没有发`)
      else if (!info.size) problems.push(`「${name}」是空的，没有发`)
      else if (info.size > MAX_FILE) problems.push(`「${name}」超过 20MB，发不了`)
      else if (!files.some((f) => f.path === path)) {
        const data = await readFile(path)
        // 按字节读：数据库、没压缩的包里也找得到，图片和视频里不会有
        const mime = MIME[extname(path).slice(1).toLowerCase()] ?? 'application/octet-stream'
        const plain = /^(image\/(?!svg)|video|audio)/.test(mime) ? '' : data.toString('latin1')
        files.push({ path, name: basename(path), mime, data, own: inside(cwd, path) && info.nlink === 1, secret: KEEPS_SECRETS.test(path) || redact(plain) !== plain || /_auth(Token)?\s*=/.test(plain) })
      }
    } catch {
      problems.push(`没找到「${name}」，没有发`)
    }
  }
  return { text, files, problems }
}

/** 名字就说明了里面是登录信息 */
const KEEPS_SECRETS = /(^|\/)(\.env(\.[^/]*)?|\.npmrc|\.netrc|\.pypirc|\.git-credentials|credentials(\.json)?|id_(rsa|dsa|ecdsa|ed25519)|[^/]+\.(pem|key|p8|p12|pfx|jks|keystore))$/i

function locate(raw: string, cwd: string): string {
  const path = raw.replace(/^["'“]|["'”]$/g, '')
  if (path.startsWith('file://')) return fileURLToPath(path)
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : resolve(cwd, path)
}

/** 会话里能直接看的图片，和别的 Agent 能直接读的文字，要标对类型 */
const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', heic: 'image/heic',
  pdf: 'application/pdf', zip: 'application/zip', mp4: 'video/mp4', mov: 'video/quicktime', mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4',
  txt: 'text/plain', log: 'text/plain', md: 'text/markdown', csv: 'text/csv', html: 'text/html', json: 'application/json', xml: 'application/xml',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}
