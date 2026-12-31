import Java from "frida-java-bridge";
import { reportMemoryAfterEachRound, type Rounds } from "./callTestFunction";
import { memoryOfAndroidApp } from "./memoryOfAndroidApp";

const rounds: Rounds = { isPaused: true, calls: 0 };

Java.perform(() => {
  let activity: Java.Wrapper;
  Java.choose("org.owasp.mastestapp.MainActivity", {
    onMatch(instance) {
      activity = Java.retain(instance);
      return "stop";
    },
    onComplete() {},
  });
  const test = Java.retain(Java.use("org.owasp.mastestapp.MastgTest").$new(activity!));
  const Thread = Java.use("java.lang.Thread");
  const Caller = Java.registerClass({
    name: "org.owasp.mastestapp.StabilityCaller",
    implements: [Java.use("java.lang.Runnable")],
    methods: {
      run() {
        while (true) {
          if (rounds.isPaused) {
            Thread.sleep(2);
            continue;
          }
          test.mastgTest();
          rounds.calls++;
        }
      },
    },
  });
  Thread.$new(Caller.$new()).start();
  reportMemoryAfterEachRound(rounds, memoryOfAndroidApp);
});
