import { register } from "node:module";
register("./loader.mjs", import.meta.url);
// A test file's results reach the runner through this process's stdout, and --test-force-exit ends it without waiting for
// what the pipe has not taken yet: on a loaded box the last tests of a file were lost with no failure (12-25: 14 of
// 1001). Written blocking, every result is out before the exit. Checked by reportWhole.test.ts.
process.stdout._handle?.setBlocking?.(true);
