import type { UserScriptMessage } from "../shared/userScript";
import { runUserScript } from "../shared/userScript";
import { iosPlatform } from "./platform";
import type { SelfTerminationReport } from "../shared/gum/selfTermination";
import { watchSelfTermination } from "../shared/gum/selfTermination";
import { IosStackTrace } from "./iosStackTrace";
import { findTypeMethods } from "./swift/swiftMethodSymbols";
import { sleepMilliseconds } from "../shared/utils";

async function outputOf(source: string): Promise<string[]> {
  const posted: UserScriptMessage[] = [];
  runUserScript("script.js", source, await iosPlatform.userScriptGlobals(source), (message) => posted.push(message));
  return posted.map((message) => ("text" in message ? message.text : ""));
}

async function waitUntil(condition: () => boolean): Promise<void> {
  while (!condition()) await sleepMilliseconds(5);
}

// Swift functions of the iOS target app (tests/target-apps/ios/value-passing).
function appFunction(type: string, name: string): NativePointer {
  for (const module of Process.enumerateModules()) {
    if (!module.path.includes(".app/") || !module.name.startsWith("MASTestApp")) continue;
    const method = findTypeMethods(module, `MASTestApp.${type}`).find((candidate) => candidate.name.includes(`.${name}(`));
    if (method) return method.address;
  }
  throw new Error(`${type}.${name}() is not in the target app`);
}

const pthreadCreate = new NativeFunction(Module.getGlobalExportByName("pthread_create"), "int", ["pointer", "pointer", "pointer", "pointer"]);

const pthreadJoin = new NativeFunction(Module.getGlobalExportByName("pthread_join"), "int", ["pointer", "pointer"]);

describe("runUserScript() with the iOS bridges", () => {
  it("gives a script every property of ObjC and Swift", async () => {
    const output = await outputOf(`
      for (const bridge of [ObjC, Swift]) {
        for (const name of Reflect.ownKeys(bridge)) void bridge[name];
      }
      console.log("read");
    `);

    expect(output).toEqual(["read"]);
  });

  it("lets a script wrap a pointer in ObjC.Object and register a class", async () => {
    const output = await outputOf(`
      const text = ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String("frooky"));
      const wrapped = new ObjC.Object(text.handle);
      console.log(wrapped, wrapped instanceof ObjC.Object);
      const Answer = ObjC.classes.FrookyUserScriptTest ?? ObjC.registerClass({
        name: "FrookyUserScriptTest",
        methods: { "- answer": { retType: "int", argTypes: [], implementation: () => 42 } },
      });
      console.log(Answer.alloc().init().answer());
    `);

    expect(output).toEqual(["frooky true", "42"]);
  });
});

describe("watchSelfTermination() in an iOS app", () => {
  // A function of the app stands in for exit(), which would end the test process.
  it("reports a call on an app thread with the app's stack and lets the thread go on", async () => {
    const reports: SelfTerminationReport[] = [];
    let received = false;
    const watch = watchSelfTermination({
      stackTrace: IosStackTrace,
      terminators: [{ name: "exit", address: appFunction("MastgLicense", "isValid") }],
      receiptTimeoutMs: 10_000,
      deliver: (report, markReceived) => {
        reports.push(report);
        setTimeout(() => {
          received = true;
          markReceived();
        }, 50);
      },
    });
    Interceptor.flush();
    const thread = Memory.alloc(Process.pointerSize);
    try {
      pthreadCreate(thread, NULL, appFunction("MastgSwiftApis", "callLicense"), NULL);
      await waitUntil(() => received);
      pthreadJoin(thread.readPointer(), NULL);

      expect(reports.map(({ call }) => call)).toEqual(["exit(9701)"]);
      expect(reports[0].nativeStackTrace[0]).toMatch(/callLicense/);
    } finally {
      watch.detach();
      Interceptor.flush();
    }
  });
});
