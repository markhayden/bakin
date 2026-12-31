/**
 * For tests where pi may pick a model or start a provider by itself: no real
 * key from the environment, and no request that leaves this machine.
 */
import { join } from 'path'

const nativeFetch = (Bun as unknown as { fetch: typeof fetch }).fetch
const CREDENTIAL_NAME = /(API_?KEY|TOKEN|SECRET|CREDENTIALS)|^(AWS|AZURE|GOOGLE|GCLOUD|CLOUDFLARE|ANTHROPIC|OPENAI|GEMINI)_/i

/** Points every home at `testDir`. `remoteRequests` lists what was refused; `restore` puts the environment back. */
export function sealEnvironment(testDir: string): { remoteRequests: string[]; restore: () => void } {
  const prior = { ...process.env }
  for (const name of Object.keys(process.env)) if (CREDENTIAL_NAME.test(name)) delete process.env[name]
  Object.assign(process.env, {
    HOME: testDir,
    PI_HOME: join(testDir, 'pi'),
    // pi reads some files from here, not from the agentDir a session is given.
    PI_CODING_AGENT_DIR: join(testDir, 'pi', 'agent'),
    BAKIN_HOME: join(testDir, 'bakin'),
    OPENCLAW_HOME: join(testDir, 'openclaw'),
  })
  const remoteRequests: string[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (new URL(url).hostname !== '127.0.0.1') {
      remoteRequests.push(url)
      throw new Error(`test refused a request to ${url}`)
    }
    return nativeFetch(input, init)
  }) as typeof fetch
  return {
    remoteRequests,
    restore: () => {
      for (const name of Object.keys(process.env)) if (!(name in prior)) delete process.env[name]
      Object.assign(process.env, prior)
      globalThis.fetch = nativeFetch
    },
  }
}
