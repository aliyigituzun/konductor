/** Soft open-file limit the long-lived Konductor processes are started with. */
export const MIN_OPEN_FILES = 10240;

/**
 * Wraps a command so it runs with at least MIN_OPEN_FILES file descriptors.
 *
 * macOS starts shells with a soft limit of 256, which Vite's watcher and Bun
 * exhaust; the symptom is an endless "low max file descriptors" log and a
 * server that never binds its port. Bun has no setrlimit, so the limit is
 * raised in a POSIX shell before exec. Raising the soft limit up to the hard
 * limit needs no privileges; when the hard limit is below MIN_OPEN_FILES the
 * soft limit is raised to the hard limit instead, and if that also fails the
 * command runs as before.
 */
export function withOpenFileLimit(command: string[]): string[] {
  const script = [
    `[ "$(ulimit -n)" -ge ${MIN_OPEN_FILES} ] 2>/dev/null`,
    `ulimit -S -n ${MIN_OPEN_FILES} 2>/dev/null`,
    `ulimit -S -n "$(ulimit -H -n)" 2>/dev/null`,
    'exec "$@"',
  ].join(" || ").replace(/ \|\| exec/, "; exec");
  return ["sh", "-c", script, "sh", ...command];
}
