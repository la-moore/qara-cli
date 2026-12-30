import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url))
const EDITOR = at('../../qara-cad/src/agent')

// without the editor beside, as in CI, there is nothing to compare with
it.skipIf(!existsSync(EDITOR)).each(['protocol.ts', 'tools.ts', 'AgentLink.ts'])('%s is the one of the editor', (name) => {
  expect(readFileSync(at(`../src/shared/${name}`), 'utf8') === readFileSync(`${EDITOR}/${name}`, 'utf8'), 'run `npm run sync`').toBe(true)
})
