import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { buildLocalEnv } from '../../src/core/sandbox/local.js'

const ORIGINAL_ENV = { ...process.env }

afterEach(() => {
  process.env = { ...ORIGINAL_ENV }
})

describe('local sandbox env', () => {
  it('preserves CARGO_HOME, RUSTUP_HOME, and proxy vars when sandboxing USERPROFILE', () => {
    process.env.USERPROFILE = 'C:\\Users\\RealUser'
    delete process.env.CARGO_HOME
    delete process.env.RUSTUP_HOME
    process.env.HTTPS_PROXY = 'http://127.0.0.1:7890'

    const sandboxHome = 'C:\\sandbox\\bot-1'
    const env = buildLocalEnv(sandboxHome)

    expect(env.HOME).toBe(sandboxHome)
    expect(env.USERPROFILE).toBe(sandboxHome)
    expect(env.BOT_HOME).toBe(sandboxHome)
    expect(env.CARGO_HOME).toBe(path.join('C:\\Users\\RealUser', '.cargo'))
    expect(env.RUSTUP_HOME).toBe(path.join('C:\\Users\\RealUser', '.rustup'))
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:7890')
  })

  it('prefers explicit CARGO_HOME and RUSTUP_HOME if set', () => {
    process.env.CARGO_HOME = 'D:\\toolchains\\cargo'
    process.env.RUSTUP_HOME = 'D:\\toolchains\\rustup'

    const env = buildLocalEnv('D:\\sandbox\\bot-2')
    expect(env.CARGO_HOME).toBe('D:\\toolchains\\cargo')
    expect(env.RUSTUP_HOME).toBe('D:\\toolchains\\rustup')
  })
})
