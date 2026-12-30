/** The origin of an address given by the user. Without HTTPS only this computer. */
export function siteOf(address: string): string {
  let url: URL
  try { url = new URL(address) } catch { throw new Error(`Not an address: ${address}`) }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw new Error(`The site must have https: ${address}`)
  return url.origin
}
