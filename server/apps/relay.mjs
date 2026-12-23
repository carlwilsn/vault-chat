// Inside an app's program's sandbox (server/apps/process.ts): starts the program and hands connections made to a socket
// file on to it. The program's own network has nothing else in it, so this file is the only way in, and there is none out.
import { spawn } from "node:child_process";
import { connect, createServer } from "node:net";
const [sock, port, command] = process.argv.slice(2);
const p = spawn("/bin/sh", ["-c", command], { stdio: ["ignore", "inherit", "inherit"] });
p.on("exit", (c, s) => process.exit(c ?? (s ? 1 : 0)));
createServer({ allowHalfOpen: true }, (a) => {
  const b = connect({ port: Number(port), host: "127.0.0.1", allowHalfOpen: true });
  a.pipe(b); b.pipe(a);
  for (const [x, y] of [[a, b], [b, a]]) x.on("error", () => y.destroy()), x.on("close", () => y.destroy());
}).listen(sock);
