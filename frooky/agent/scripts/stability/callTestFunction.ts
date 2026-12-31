const ROUND_MS = 10_000;
// For the events and the threads of the last calls to end.
const PAUSE_MS = 2500;

export type AppMemory = { native: number; java?: number };

export type Rounds = { isPaused: boolean; calls: number };

// The thread of the app calls its test function while `isPaused` is false. `scripts/stability_lib/_app_run.py` reads the lines.
export function reportMemoryAfterEachRound(rounds: Rounds, memoryOfApp: () => AppMemory): void {
  rounds.isPaused = true;
  setTimeout(() => {
    gc!();
    console.log(`MEMORY ${JSON.stringify({ calls: rounds.calls, ...memoryOfApp(), agent: Frida.heapSize })}`);
    rounds.isPaused = false;
    setTimeout(() => reportMemoryAfterEachRound(rounds, memoryOfApp), ROUND_MS);
  }, PAUSE_MS);
}
