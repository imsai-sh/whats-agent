import { execFile } from 'node:child_process'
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
