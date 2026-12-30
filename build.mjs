// Compiles the program into one file with Bun, for this computer or for a given system: `node build.mjs [target]`.
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const BUN = process.env.BUN ?? 'bun', VERSION = '1.5.0'
const at = (path) => fileURLToPath(new URL(path, import.meta.url))
/** Processors without AVX2 are served too. */
export const TARGETS = { 'darwin-arm64': 'bun-darwin-arm64', 'darwin-x64': 'bun-darwin-x64', 'linux-arm64': 'bun-linux-arm64', 'linux-x64': 'bun-linux-x64-baseline', 'windows-x64': 'bun-windows-x64-baseline' }

/** The path of the program made. */
export function build(target) {
  const found = execFileSync(BUN, ['--version'], { encoding: 'utf8' }).trim()
  if (found !== VERSION) throw new Error(`Bun ${VERSION} is needed, not ${found}`)
  const out = at(`dist/${target}/qara${target.startsWith('windows') ? '.exe' : ''}`)
  mkdirSync(at(`dist/${target}`), { recursive: true })
  // the program must not take settings from the folder it is started in
  execFileSync(BUN, ['build', '--compile', '--minify', '--no-compile-autoload-dotenv', '--no-compile-autoload-bunfig', `--target=${TARGETS[target]}`, at('src/cli.ts'), '--outfile', out], { stdio: 'inherit' })
  // without a signature, if only one of its own, macOS does not start a program
  if (target.startsWith('darwin')) {
    const [sign, ...args] = process.platform === 'darwin' ? ['codesign', '-f', '-s', '-'] : ['rcodesign', 'sign']
    execFileSync(sign, [...args, out], { stdio: 'inherit' })
  }
  return out
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const target = process.argv[2] ?? `${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`
  if (!TARGETS[target]) throw new Error(`Unknown target ${target}: ${Object.keys(TARGETS).join(', ')}`)
  console.log(build(target))
}
