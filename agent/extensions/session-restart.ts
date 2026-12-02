import { execFileSync } from "node:child_process";
import { pendingLater } from "../harness/gate/later.ts";
import { createSessionRestart, markRelaunch, restartDir } from "../harness/restart/restart.ts";
import type { RestartApi, SessionRestart } from "../harness/restart/restart.ts";

function startedAt(pid: number): string | undefined {
	try {
		return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 3000 }).trim() || undefined;
	} catch {
		return undefined;
	}
}

const PRESS_ENTER = 'import fcntl, os, termios\nfd = os.open("/dev/tty", os.O_RDWR)\nfcntl.ioctl(fd, termios.TIOCSTI, b"\\r")';

/** why(vendor): @oh-my-pi/pi-coding-agent@19.2.0 removed ctx.ui.setEditorComponent and gives extensions no composer submit; Enter goes in through TIOCSTI, tty(4) man page. */
function pressEnter(): boolean {
	try {
		execFileSync("python3", ["-c", PRESS_ENTER], { stdio: "ignore", timeout: 3000 });
		return true;
	} catch {
		return false;
	}
}

/** Lets an interactive main session restart itself through omp's own composer: when the agent calls `session_restart`, and after a harness deploy. */
export default function registerSessionRestart(pi: RestartApi): SessionRestart {
	const started = startedAt(process.pid);
	const relaunched = started === undefined ? undefined : markRelaunch(restartDir(), process.pid, started, process.argv);
	return createSessionRestart(pi, pressEnter, pendingLater, () => relaunched);
}
