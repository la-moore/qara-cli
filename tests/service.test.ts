import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { serviceOf, type Exec, type ServiceOptions } from '../src/service'

let home: string, calls: string[][]
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'qara Папка & ')); calls = [] })
afterEach(() => rmSync(home, { recursive: true, force: true }))

const execOf = (code: (line: string) => number = () => 0): Exec => async (program, args) => {
  calls.push([program, ...args])
  return { code: code([program, ...args].join(' ')), out: '' }
}
const launch = vi.fn()
const make = (platform: NodeJS.Platform, more: Partial<ServiceOptions> = {}) => {
  launch.mockClear()
  return serviceOf({ platform, home, program: join(home, 'bin', 'qara'), exec: execOf(), launch, pid: () => null, uid: 501, pause: async () => {}, ...more })
}
const lines = () => calls.map((c) => c.join(' '))

it('writes a LaunchAgent that starts again after a failure, with the path whole', async () => {
  const service = make('darwin', { args: ['--site', 'https://cad.test/?a&b'] })
  expect(await service.install()).toBe('started')
  const plist = readFileSync(join(home, 'Library/LaunchAgents/ru.la-moore.qara.plist'), 'utf8')
  expect(plist).toContain('<key>RunAtLoad</key><true/>')
  expect(plist).toContain('<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>')
  const escaped = join(home, 'bin', 'qara').replace('&', '&amp;')
  expect(plist).toContain(`<array><string>${escaped}</string><string>serve</string><string>--site</string><string>https://cad.test/?a&amp;b</string></array>`)
  // the old one is stopped first, so a second installation makes no second service
  expect(lines().map((l) => l.split(' ')[1])).toEqual(['bootout', 'bootstrap'])
  await service.install()
  expect(lines().filter((l) => l.includes('bootout'))).toHaveLength(2)
  await service.remove()
  expect(existsSync(join(home, 'Library/LaunchAgents/ru.la-moore.qara.plist'))).toBe(false)
})

it('tries again while the old LaunchAgent is still ending', async () => {
  let left = 2
  expect(await make('darwin', { exec: execOf((l) => l.includes('bootstrap') && left-- > 0 ? 5 : 0) }).install()).toBe('started')
  expect(lines().filter((l) => l.includes('bootstrap'))).toHaveLength(3)
})

it('makes a unit of systemd', async () => {
  const service = make('linux', { program: '/home/Ж & %h/$HOME "q"/qara' })
  expect(await service.install()).toBe('started')
  const path = join(home, '.config/systemd/user/qara.service'), unit = readFileSync(path, 'utf8')
  expect(unit).toContain('ExecStart="/home/Ж & %%h/$$HOME \\"q\\"/qara" "serve"')
  expect(unit).toContain('Restart=on-failure')
  expect(unit).toContain('WantedBy=default.target')
  expect(lines().slice(-3)).toEqual(['systemctl --user daemon-reload', 'systemctl --user enable qara.service', 'systemctl --user restart qara.service'])
  await service.remove()
  expect(existsSync(path)).toBe(false)
})

it('says to start by hand without systemd, and starts it for now', async () => {
  expect(await make('linux', { exec: execOf((l) => l.startsWith('systemctl') ? 1 : 0) }).install()).toBe('manual')
  expect(existsSync(join(home, '.config'))).toBe(false)
  expect(launch).toHaveBeenCalledWith(join(home, 'bin', 'qara'), ['serve'])
})

it('starts with Windows, and at once in place of the one that runs', async () => {
  const service = make('win32', { program: 'C:\\Users\\Ж & Co\\qara.exe', pid: () => 77 })
  expect(await service.install()).toBe('started')
  expect(calls).toContainEqual(['reg', 'add', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'Qara', '/t', 'REG_SZ', '/d', 'conhost.exe --headless "C:\\Users\\Ж & Co\\qara.exe" serve', '/f'])
  // only a process that is ours: the number may have passed to another
  expect(calls).toContainEqual(['taskkill', '/F', '/T', '/FI', 'PID eq 77', '/FI', 'IMAGENAME eq qara.exe'])
  expect(launch).toHaveBeenCalledWith('C:\\Users\\Ж & Co\\qara.exe', ['serve'])
  await service.remove()
  expect(lines().at(-1)).toContain('reg delete')
})
