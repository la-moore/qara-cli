// Makes the files of a release in `dist/release`: programs for all systems, their checksums, and the signed `latest.json`.
// The key is in QARA_RELEASE_KEY (Ed25519, PKCS #8 in base64). `--new-key` makes a pair.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { build, TARGETS } from './build.mjs'
import { PUBLIC_KEY } from './src/update.ts'

const der = { public: { type: 'spki', format: 'der' }, private: { type: 'pkcs8', format: 'der' } }
if (process.argv.includes('--new-key')) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  console.log(`PUBLIC_KEY in src/update.ts:\n${publicKey.export(der.public).toString('base64')}\n\nQARA_RELEASE_KEY, a secret; keep a copy outside GitHub, without it no update can be made:\n${privateKey.export(der.private).toString('base64')}`)
  process.exit()
}

const { version } = JSON.parse(readFileSync(new URL('package.json', import.meta.url), 'utf8'))
const tag = process.env.GITHUB_REF_NAME
if (tag && tag !== `v${version}`) throw new Error(`The tag ${tag} is not of version ${version}`)
if (!process.env.QARA_RELEASE_KEY) throw new Error('QARA_RELEASE_KEY is not set')
const key = createPrivateKey({ key: Buffer.from(process.env.QARA_RELEASE_KEY, 'base64'), ...der.private })
// programs already installed would refuse it
if (createPublicKey(key).export(der.public).toString('base64') !== PUBLIC_KEY) throw new Error('QARA_RELEASE_KEY is not the pair of PUBLIC_KEY in src/update.ts')

const out = fileURLToPath(new URL('dist/release/', import.meta.url))
rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })
const files = {}
for (const target of Object.keys(TARGETS)) {
  const name = `qara-${target}.gz`, body = gzipSync(readFileSync(build(target)), { level: 9 })
  files[name] = { sha256: createHash('sha256').update(body).digest('hex'), size: body.length }
  writeFileSync(out + name, body)
  writeFileSync(`${out}${name}.sha256`, `${files[name].sha256}  ${name}\n`)
}
const latest = Buffer.from(JSON.stringify({ version, files }, null, 2))
writeFileSync(out + 'latest.json', latest)
writeFileSync(out + 'latest.json.sig', sign(null, latest, key).toString('base64'))
console.log(`Version ${version} is in ${out}`)
