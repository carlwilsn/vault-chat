/** True while one of the agent's own steps runs in this window (src/webDrive.ts, src/appDrive.ts): its events are made
 *  by a script, not by Carl, so what follows his clicks, keys and focus leaves them out. */
export const agentActs = (): boolean => typeof window !== "undefined" && !!(window as { __vcAgentStep?: number }).__vcAgentStep;
