declare module "@oh-my-pi/pi-coding-agent/config/registry" {
	/** The registry setting handle at `path`. The omp binary ships no type declarations, so this names only the host module surface the harness imports. */
	export function lookup(path: string): unknown;
}
