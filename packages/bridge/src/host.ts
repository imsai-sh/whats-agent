import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { promisify } from 'node:util'

let name: Promise<string> | undefined

/** 这台电脑是什么机型，用来区分两台电脑上的同名 Bot。不用电脑名：那里面多半有主人的名字，群里的人都看得到 */
export const computer = () => (name ??= detect().catch(() => ({ darwin: 'Mac', win32: 'Windows' })[process.platform as string] ?? 'Linux'))

async function detect(): Promise<string> {
  if (process.platform !== 'darwin') throw new Error('只有 Mac 查得到机型')
  const { stdout } = await promisify(execFile)('/usr/sbin/system_profiler', ['-json', 'SPHardwareDataType'], { timeout: 5000 })
  return String(JSON.parse(stdout).SPHardwareDataType[0].machine_name || 'Mac')
}

let machine: Promise<string> | undefined

/** 这台机器自己的名字，如「客厅的 Mac mini」、web-01。只给主人看，几台 Linux 服务器靠它分清 */
export const machineName = () =>
  (machine ??= (process.platform === 'darwin' ? promisify(execFile)('/usr/sbin/scutil', ['--get', 'ComputerName'], { timeout: 5000 }) : Promise.reject())
    .then(({ stdout }) => stdout.trim())
    .catch(() => '')
    // 阿里云默认的主机名是一串乱码，如 iZbp1abcZ，认不出是哪台
    .then((name) => name || hostname().split('.')[0]!.replace(/^iZ\w+Z$/, '阿里云服务器')))

let id: Promise<string> | undefined

/**
 * 这台机器的标识，同一台机器上的插件报的一样，服务端就知道它们在一起。算法和 plugins 里的保持一致。
 * 只上报哈希。Linux 带上主机名：用同一个镜像开的服务器，machine-id 可能一样
 */
export const machineId = () => (id ??= identify().then((s) => createHash('sha256').update(`whatsagent ${s}`).digest('hex').slice(0, 32)))

async function identify(): Promise<string> {
  if (process.platform === 'darwin') {
    const { stdout } = await promisify(execFile)('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { timeout: 5000 }).catch(() => ({ stdout: '' }))
    const uuid = stdout.match(/"IOPlatformUUID" = "([^"]+)"/)?.[1]
    if (uuid) return uuid
  }
  const machine = await readFile('/etc/machine-id', 'utf8').catch(() => '')
  return `${machine.trim()} ${hostname().toLowerCase()}`
}
