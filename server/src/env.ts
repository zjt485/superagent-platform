/**
 * Loads `.env` for local runs without overriding real environment variables.
 * Desktop mode sets SUPERAGENT_ENV_FILE so settings live under userData.
 */
export function resolveEnvFilePath(): string | null {
  const explicit = process.env.SUPERAGENT_ENV_FILE?.trim()
  if (explicit) return explicit
  return null
}

export function loadLocalEnv(): void {
  const candidates = [
    ...(process.env.SUPERAGENT_ENV_FILE ? [process.env.SUPERAGENT_ENV_FILE] : []),
    '.env',
    '../.env',
  ]
  for (const file of candidates) {
    try {
      process.loadEnvFile(file)
    } catch {
      // File is optional.
    }
  }
}
