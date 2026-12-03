// The daemon's Unix socket and the client's connection to it. The file mode is the access
// control and the user account the trust boundary: the socket's directory is 0700, the socket
// 0600, both owned by the user, and there are no tokens or TLS.
import { join } from "node:path";

export { checkSocket, dialSocket, type SocketFetch, socketAgent, socketFetch } from "./dial.ts";
export { type Closer, listenSocket, PROBE_TIMEOUT_MS } from "./listen.ts";

/** The socket of app in its runtime directory (pathsFor(app).runtime): <runtime>/<app>.sock. */
export function socketPath(runtimeDir: string, app: string): string {
	return join(runtimeDir, `${app}.sock`);
}
