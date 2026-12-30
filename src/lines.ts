// A program that speaks JSON, one message on a line.
import { spawn } from 'node:child_process'

export interface LinesOptions {
  cwd: string
  env: NodeJS.ProcessEnv
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onLine(message: any): void
  /** Once, when the program has ended or did not start. `said`: the end of what it wrote about its trouble. */
  onEnd(said: string): void
}

export function openLines(command: string, args: string[], { cwd, env, onLine, onEnd }: LinesOptions): { send(message: object): void; close(): void } {
  const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  let said = '', rest = '', live = true
  const end = (text: string) => { if (live) { live = false; onEnd(text) } }
  child.stdout.setEncoding('utf8').on('data', (d: string) => {
    const lines = (rest + d).split('\n')
    rest = lines.pop()!
    for (const line of lines) {
      let message
      // a stray line of a program is not a reason to fail
      try { message = JSON.parse(line) } catch { continue }
      if (live) onLine(message)
    }
  })
  child.stderr.setEncoding('utf8').on('data', (d: string) => { said = (said + d).slice(-800) })
  child.stdin.on('error', () => {})
  child.on('error', (e) => end(e.message))
  // the last lines come before `close`, which a program left behind may hold up
  child.on('close', () => end(said.trim())).on('exit', () => setTimeout(() => end(said.trim()), 1000).unref())
  return {
    send(message) { if (child.stdin.writable) child.stdin.write(JSON.stringify(message) + '\n') },
    close() { child.stdin.end(); child.kill() },
  }
}
