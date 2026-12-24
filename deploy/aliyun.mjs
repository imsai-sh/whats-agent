// 部署到阿里云轻量应用服务器。命令和文件都经云助手送过去，不需要事先配 SSH 密钥，只需要配置好的 aliyun CLI。
//   SWAS_INSTANCE=<实例 ID> [SWAS_REGION=cn-hangzhou] [ALIYUN_PROFILE=…] node deploy/aliyun.mjs <命令>
// 命令：
//   deploy          构建并更新（第一次还要设置 PUBLIC_URL）
//   downloads       把 apps/server/downloads 里的桌面版安装包传上去，已经装好的桌面版随后会自己更新
//   ios <版本号> <构建号> <安装链接> [最低构建号]
//                   TestFlight 或 App Store 上能装到新版后执行，旧版 App 会提示更新；低于最低构建号的必须更新才能用
//   group <图片> <到期日>
//                   换微信用户反馈群的二维码：微信里导出的图片（在 Mac 上执行，会自动裁剪），到期日照图上写的填，如 2026-12-31
//   logs            看最近的日志。没配发信服务时，登录验证码也在里面
//   run <脚本文件>  以 root 在服务器上执行一个脚本
import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'

const { SWAS_INSTANCE, SWAS_REGION = 'cn-hangzhou', ALIYUN_PROFILE, PUBLIC_URL } = process.env
if (!SWAS_INSTANCE) throw new Error('请设置 SWAS_INSTANCE（轻量应用服务器的实例 ID）')
const root = join(import.meta.dirname, '..')
/** 云助手一条命令最多 16KB 左右 */
const CHUNK = 12_000
const PARALLEL = 4

async function swas(action, params) {
  const args = ['swas-open', action, '--RegionId', SWAS_REGION, ...(ALIYUN_PROFILE ? ['--profile', ALIYUN_PROFILE] : [])]
  for (const [k, v] of Object.entries(params)) args.push(`--${k}`, String(v))
  const { stdout } = await promisify(execFile)('aliyun', args, { maxBuffer: 1 << 26 })
  return JSON.parse(stdout)
}

/** 以 root 执行一段脚本，返回输出；失败就抛错 */
async function run(script, timeout = 60) {
  const { InvokeId } = await swas('RunCommand', { InstanceId: SWAS_INSTANCE, Name: 'agent-im', Type: 'RunShellScript', Timeout: timeout, CommandContent: script })
  for (const deadline = Date.now() + (timeout + 20) * 1000; Date.now() < deadline; ) {
    await sleep(1000)
    const { InvocationResult: r } = await swas('DescribeInvocationResult', { InstanceId: SWAS_INSTANCE, InvokeId })
    if (['Pending', 'Running', 'Scheduled'].includes(r.InvocationStatus)) continue
    const output = Buffer.from(r.Output ?? '', 'base64').toString()
    if (r.InvocationStatus !== 'Success') throw new Error(`服务器上执行失败（${r.InvocationStatus}，退出码 ${r.ExitCode}）：\n${output}`)
    return output
  }
  throw new Error('等待服务器执行结果超时')
}

/** 传一个文件过去：切块并行传，拼好后校验 */
async function upload(data, target) {
  const text = data.toString('base64')
  const parts = Array.from({ length: Math.ceil(text.length / CHUNK) }, (_, i) => text.slice(i * CHUNK, (i + 1) * CHUNK))
  await run(`rm -rf ${target}.parts && mkdir -m 700 ${target}.parts`)
  let next = 0
  await Promise.all(
    Array.from({ length: PARALLEL }, async () => {
      while (next < parts.length) {
        const i = next++
        await run(`printf %s '${parts[i]}' > ${target}.parts/${String(i).padStart(4, '0')}`)
        process.stdout.write(`\r上传 ${Math.min(next, parts.length)}/${parts.length}`)
      }
    }),
  )
  console.log()
  const sha256 = createHash('sha256').update(data).digest('hex')
  await run(`cat ${target}.parts/* | base64 -d > ${target} && rm -r ${target}.parts && echo '${sha256}  ${target}' | sha256sum -c`)
}

async function deploy() {
  if (PUBLIC_URL && !/^https?:\/\/[\w.:[\]-]+$/.test(PUBLIC_URL)) throw new Error('PUBLIC_URL 只写协议、域名和端口，例如 https://chat.example.com')
  execFileSync('pnpm', ['build'], { cwd: root, stdio: 'inherit' })
  const dir = mkdtempSync(join(tmpdir(), 'agent-im-deploy-'))
  try {
    for (const part of ['dist', 'migrations']) cpSync(join(root, 'apps/server', part), join(dir, part), { recursive: true })
    cpSync(join(root, 'deploy/setup.sh'), join(dir, 'setup.sh'))
    const tgz = execFileSync('tar', ['czf', '-', '-C', dir, 'dist', 'migrations', 'setup.sh'], { env: { ...process.env, COPYFILE_DISABLE: '1' }, maxBuffer: 1 << 28 })
    const target = '/root/agent-im.tgz'
    await upload(tgz, target)
    console.log(await run(`set -e; tar xzf ${target} -C /root setup.sh; trap 'rm -f ${target} /root/setup.sh' EXIT; PUBLIC_URL='${PUBLIC_URL ?? ''}' bash /root/setup.sh ${target}`, 300))
  } finally {
    rmSync(dir, { recursive: true })
  }
}

/**
 * 安装包有上百 MB，云助手传不了，走 SSH。临时生成一把密钥，只能往下载目录里解包，
 * 半小时后自动失效，传完就从服务器上删掉。
 */
async function downloads() {
  const source = join(root, 'apps/server/downloads')
  if (!existsSync(join(source, 'latest.json'))) throw new Error('apps/server/downloads 里没有 latest.json，请先运行 pnpm --filter @agent-im/desktop release')
  const { files: installers, updates = [] } = JSON.parse(readFileSync(join(source, 'latest.json'), 'utf8'))
  const files = [...installers, ...updates]
  const { Instances } = await swas('ListInstances', { InstanceIds: JSON.stringify([SWAS_INSTANCE]) })
  const host = Instances[0].PublicIpAddress
  const dir = mkdtempSync(join(tmpdir(), 'agent-im-key-'))
  const marker = `agent-im-upload-${createHash('sha256').update(dir + Date.now()).digest('hex').slice(0, 12)}`
  const authorized = '/root/.ssh/authorized_keys'
  try {
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', marker, '-f', join(dir, 'key')])
    const key = readFileSync(join(dir, 'key.pub'), 'utf8').trim()
    // 先传到临时目录，清单和安装包都齐了再换上去，下载页不会指向传了一半的文件
    const receive = 'set -e; cd /opt/agent-im; rm -rf downloads.new; mkdir -m 755 downloads.new; tar xf - -C downloads.new --no-same-owner; for f in ios.json group.json group.png; do [ ! -f downloads/$f ] || cp -p downloads/$f downloads.new/; done; rm -rf downloads; mv downloads.new downloads'
    const hostKey = await run(`set -e
      install -d -m 700 /root/.ssh; touch ${authorized}; chmod 600 ${authorized}
      [ -z "$(tail -c1 ${authorized})" ] || echo >> ${authorized}
      cat >> ${authorized} <<'KEY'
restrict,expiry-time="${new Date(Date.now() + 30 * 60_000).toISOString().replace(/[-:T]/g, '').slice(0, 12)}Z",command="${receive}" ${key}
KEY
      cat /etc/ssh/ssh_host_ed25519_key.pub`)
    writeFileSync(join(dir, 'known_hosts'), `${host} ${hostKey.trim()}\n`)
    await new Promise((resolve, reject) => {
      const tar = spawn('tar', ['cf', '-', '-C', source, 'latest.json', ...files.map((f) => f.name)], { env: { ...process.env, COPYFILE_DISABLE: '1' }, stdio: ['ignore', 'pipe', 'inherit'] })
      const ssh = spawn('ssh', ['-T', '-o', 'LogLevel=ERROR', '-i', join(dir, 'key'), '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', `UserKnownHostsFile=${join(dir, 'known_hosts')}`, `root@${host}`], { stdio: ['pipe', 'inherit', 'inherit'] })
      tar.stdout.pipe(ssh.stdin)
      ssh.stdin.on('error', () => {})
      ssh.once('exit', (code) => (code ? reject(new Error(`上传失败，ssh 退出码 ${code}`)) : resolve()))
    })
    console.log(await run(`cd /opt/agent-im/downloads && sha256sum -c <<'SUMS'\n${files.map((f) => `${f.sha256}  ${f.name}`).join('\n')}\nSUMS`))
  } finally {
    await run(`sed -i '/${marker}$/d' ${authorized}`)
    rmSync(dir, { recursive: true })
  }
}

/** 公布 iPhone App 的新版本 */
async function ios([version, build, url, minBuild]) {
  if (!/^\d+(\.\d+)+$/.test(version ?? '') || ![build, minBuild ?? '1'].every((n) => /^[1-9]\d*$/.test(n ?? '')) || !/^https:\/\/[\w./?=&%-]+$/.test(url ?? '')) {
    throw new Error('用法：node deploy/aliyun.mjs ios <版本号> <构建号> <安装链接> [最低构建号]')
  }
  if (Number(minBuild ?? 1) > Number(build)) throw new Error('最低构建号不能比新版的构建号还大，否则谁都用不了')
  const release = JSON.stringify({ version, build: Number(build), ...(minBuild ? { minBuild: Number(minBuild) } : {}), url })
  console.log(await run(`set -e; cd /opt/agent-im/downloads; printf %s '${release}' > ios.json.new; chmod 644 ios.json.new; mv ios.json.new ios.json; cat ios.json`))
}

/** 换微信用户反馈群的二维码，到期后各端自动不再显示 */
async function group([picture, expires]) {
  if (!picture || !/^\d{4}-\d\d-\d\d$/.test(expires ?? '') || !(Date.parse(`${expires}T00:00:00+08:00`) > Date.now())) {
    throw new Error('用法：node deploy/aliyun.mjs group <微信导出的群二维码图片> <到期日，如 2026-12-31>')
  }
  const dir = mkdtempSync(join(tmpdir(), 'agent-im-group-'))
  try {
    const qr = join(dir, 'group.png')
    execFileSync('swift', [join(root, 'deploy/crop-qr.swift'), picture, qr], { stdio: 'inherit' })
    await upload(readFileSync(qr), '/root/group.png')
    console.log(await run(`set -e; cd /opt/agent-im/downloads; install -m 644 /root/group.png group.png.new; rm /root/group.png; printf %s '${JSON.stringify({ expires })}' > group.json.new; chmod 644 group.json.new; mv group.png.new group.png; mv group.json.new group.json; cat group.json`))
  } finally {
    rmSync(dir, { recursive: true })
  }
}

const [command, file, ...rest] = process.argv.slice(2)
if (command === 'deploy') await deploy()
else if (command === 'downloads') await downloads()
else if (command === 'ios') await ios([file, ...rest])
else if (command === 'group') await group([file, ...rest])
else if (command === 'logs') console.log(await run('journalctl -u agent-im -n 80 --no-pager -o cat'))
else if (command === 'run' && file) console.log(await run(readFileSync(file, 'utf8'), 300))
else throw new Error('用法：node deploy/aliyun.mjs deploy | downloads | ios … | group … | logs | run <脚本文件>')
