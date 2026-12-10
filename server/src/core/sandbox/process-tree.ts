import { execFile, type ChildProcess } from 'node:child_process'

/**
 * Terminates a spawned child process and any descendant processes in its tree.
 * On POSIX, requires spawning with `detached: true` so `-pid` targets the process group.
 */
export function killProcessTree(child: ChildProcess): void {
  const pid = child.pid
  if (!pid) {
    try {
      child.kill('SIGKILL')
    } catch {
      // ignore
    }
    return
  }

  if (process.platform === 'win32') {
    execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => {
      try {
        if (!child.killed) child.kill('SIGKILL')
      } catch {
        // ignore
      }
    })
    return
  }

  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      // ignore
    }
  }
}
