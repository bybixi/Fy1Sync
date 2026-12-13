import { mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { FiltersEngine, adsAndTrackingLists } from '@ghostery/adblocker'
import { ProxyAgent, fetch as undiciFetch } from 'undici'

const OUTPUT_URL = new URL('../electron/assets/youtube-adblock.bin', import.meta.url)

function resolveProxyDispatcher() {
  const proxyUrl =
    process.env.HTTPS_PROXY
    || process.env.https_proxy
    || process.env.HTTP_PROXY
    || process.env.http_proxy
    || 'http://127.0.0.1:7897'
  try {
    return new ProxyAgent(proxyUrl)
  } catch {
    return undefined
  }
}

export async function buildYouTubeAdblockAsset() {
  const dispatcher = resolveProxyDispatcher()
  const fetchWithFallback = async (input, init = {}) => {
    try {
      return await fetch(input, init)
    } catch (directError) {
      if (!dispatcher) throw directError
      return undiciFetch(input, { ...init, dispatcher })
    }
  }

  const engine = await FiltersEngine.fromLists(fetchWithFallback, adsAndTrackingLists, {
    loadCosmeticFilters: false,
    loadGenericCosmeticsFilters: false,
    enableHtmlFiltering: false,
    enableCompression: true,
    loadNetworkFilters: true,
  })
  const bytes = engine.serialize()
  await mkdir(new URL('.', OUTPUT_URL), { recursive: true })
  await writeFile(OUTPUT_URL, bytes)
  return {
    path: fileURLToPath(OUTPUT_URL),
    bytes: bytes.byteLength,
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await buildYouTubeAdblockAsset()
  console.log(`Built ${result.path} (${(result.bytes / 1024).toFixed(1)} KB)`)
}
