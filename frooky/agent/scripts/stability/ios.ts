import { reportMemoryAfterEachRound, type Rounds } from "./callTestFunction";
import { memoryOfIosApp } from "./memoryOfIosApp";

// static MastgTest.mastgTest(completion: @escaping (String) -> Void)
const TEST_FUNCTION = /^_?\$s10MASTestApp9MastgTestV.*10completionyySSc_tFZ$/;
const MAX_RUNNING_CALLS = 2;

const rounds: Rounds = { isPaused: true, calls: 0 };

function testFunction(): NativePointer {
  for (const module of Process.enumerateModules()) {
    if (!module.name.startsWith("MASTestApp")) continue;
    const symbol = module.enumerateSymbols().find(({ name, address }) => TEST_FUNCTION.test(name) && !address.isNull());
    if (symbol) return symbol.address;
  }
  throw new Error("The app has no symbol of MastgTest.mastgTest(completion:)");
}

const exported = (name: string) => Module.getGlobalExportByName(name);
const mastgTest = new NativeFunction(testFunction(), "void", ["pointer", "pointer"], { exceptions: "propagate" });
const usleep = new NativeFunction(exported("usleep"), "int", ["uint"]);
const poolPush = new NativeFunction(exported("objc_autoreleasePoolPush"), "pointer", []);
const poolPop = new NativeFunction(exported("objc_autoreleasePoolPop"), "void", ["pointer"]);
const pthreadCreate = new NativeFunction(exported("pthread_create"), "int", ["pointer", "pointer", "pointer", "pointer"]);

let started = 0;
const completion = new NativeCallback(() => void rounds.calls++, "void", ["pointer", "pointer"]);

const callAgainAndAgain = new NativeCallback(
  () => {
    while (true) {
      if (rounds.isPaused || started - rounds.calls > MAX_RUNNING_CALLS) {
        usleep(1000);
        continue;
      }
      started++;
      const pool = poolPush();
      mastgTest(completion, NULL);
      poolPop(pool);
    }
  },
  "pointer",
  ["pointer"],
);

// QuickJS would free them while the thread of the app runs through them.
Object.assign(globalThis, { keptCallbacks: [completion, callAgainAndAgain] });
pthreadCreate(Memory.alloc(Process.pointerSize), NULL, callAgainAndAgain, NULL);
reportMemoryAfterEachRound(rounds, memoryOfIosApp);
