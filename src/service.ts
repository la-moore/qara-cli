// Keeps `qara serve` running in the background for this user, from the sign-in on, without the rights of an administrator.
import { spawn } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

/** Runs a program to its end; `out` is all it wrote. Never throws. */
export type Exec = (program: string, args: string[]) => Promise<{ code: number; out: string }>

export interface ServiceOptions {
  platform: NodeJS.Platform
  home: string
  /** This program. */
  program: string
  exec: Exec
  /** After `serve`. */
  args?: string[]
  /** The process of the service that runs, if it is known. */
  pid(): number | null
  /** Starts a program that outlives this one. */
  launch?(program: string, args: string[]): void
  uid?: number
  pause?(ms: number): Promise<unknown>
}
export interface Service {
  /** Starts it anew. `manual`: it runs now, but will not start with the computer. */
  install(): Promise<'started' | 'manual'>
  stop(): Promise<void>
  remove(): Promise<void>
}

const LABEL = 'ru.la-moore.qara', UNIT = 'qara.service'
const RUN = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'

const xml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const plist = (command: string[]) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${LABEL}</string>
<key>ProgramArguments</key><array>${command.map((c) => `<string>${xml(c)}</string>`).join('')}</array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ProcessType</key><string>Interactive</string>
</dict></plist>
`
/** In a unit `%` and `$` have a meaning inside quotes too. */
const quoted = (text: string) => `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%').replaceAll('$', '$$$$')}"`
const unit = (command: string[]) => `[Unit]
Description=Qara CAD: agents of this computer

[Service]
ExecStart=${command.map(quoted).join(' ')}
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
`

export function launchDetached(program: string, args: string[]): void {
  spawn(program, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref()
}

export function serviceOf({ platform, home, program, exec, args = [], pid, launch = launchDetached, uid = process.getuid?.() ?? 0, pause = sleep }: ServiceOptions): Service {
  const serve = ['serve', ...args]
  function put(path: string, text: string): void {
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, text)
  }

  if (platform === 'darwin') {
    const path = posix.join(home, 'Library/LaunchAgents', `${LABEL}.plist`)
    const stop = async () => { await exec('launchctl', ['bootout', `gui/${uid}/${LABEL}`]) }
    return {
      async install() {
        put(path, plist([program, ...serve]))
        await stop()
        // refused while the old one is ending
        for (let i = 0; i < 20; i++) {
          if (!(await exec('launchctl', ['bootstrap', `gui/${uid}`, path])).code) return 'started'
          await pause(250)
        }
        launch(program, serve)
        return 'manual'
      },
      stop,
      async remove() { await stop(); rmSync(path, { force: true }) },
    }
  }

  if (platform === 'win32') {
    // the filter by name: the number may have passed to another program
    const stop = async () => {
      const id = pid()
      if (id) await exec('taskkill', ['/F', '/T', '/FI', `PID eq ${id}`, '/FI', 'IMAGENAME eq qara.exe'])
    }
    return {
      async install() {
        const line = `conhost.exe --headless "${program}" ${serve.join(' ')}`
        const { code } = await exec('reg', ['add', RUN, '/v', 'Qara', '/t', 'REG_SZ', '/d', line, '/f'])
        await stop()
        launch(program, serve)
        return code ? 'manual' : 'started'
      },
      stop,
      async remove() { await stop(); await exec('reg', ['delete', RUN, '/v', 'Qara', '/f']) },
    }
  }

  const path = posix.join(home, '.config/systemd/user', UNIT)
  const systemctl = (...a: string[]) => exec('systemctl', ['--user', ...a])
  const stop = async () => {
    await systemctl('stop', UNIT)
    const id = pid()
    // started by hand; the name is asked because the number may have passed to another program
    if (id && /(^|\/)qara$/m.test((await exec('ps', ['-p', String(id), '-o', 'comm='])).out.trim())) await exec('kill', [String(id)])
  }
  return {
    async install() {
      if ((await systemctl('show-environment')).code) {
        await stop()
        launch(program, serve)
        return 'manual'
      }
      put(path, unit([program, ...serve]))
      await systemctl('daemon-reload')
      await systemctl('enable', UNIT)
      if (!(await systemctl('restart', UNIT)).code) return 'started'
      launch(program, serve)
      return 'manual'
    },
    stop,
    async remove() {
      await systemctl('disable', UNIT)
      await stop()
      rmSync(path, { force: true })
      await systemctl('daemon-reload')
    },
  }
}
