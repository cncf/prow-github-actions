import type { Platform } from '../src/platform'

import { describe, expect, it, vi } from 'vitest'

import { platform } from '../src/platform'
import { run } from '../src/run'

// what platform() answered when run() was invoked; the entry point must have installed its own by then
const seen = vi.hoisted(() => ({ byRun: undefined as unknown }))

vi.mock('../src/run', async () => {
  const { platform } = await import('../src/platform')
  return {
    run: vi.fn(() => {
      seen.byRun = platform()
      return Promise.resolve()
    }),
  }
})

describe('main', () => {
  it('installs the Actions platform, then invokes run once under it', async () => {
    const installedBySetup: Platform = platform()

    await import('../src/main')

    expect(run).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledWith()
    // setPlatform(actionsPlatform()) replaced the platform the test setup had installed, before run() read it
    const installedByMain = platform()
    expect(installedByMain).not.toBe(installedBySetup)
    expect(seen.byRun).toBe(installedByMain)
    expect(installedByMain.capabilities()).toEqual({ readOnlyForkToken: true })
  })
})
