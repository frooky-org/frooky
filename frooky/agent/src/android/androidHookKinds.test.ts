import type { AgentContext } from "../shared/hook/agentContext";
import { androidHookKinds } from "./androidHookKinds";
import { JavaHookManager } from "./java/hook/javaHookManager";

describe("androidHookKinds()", () => {
  it("registers the Java and the native kind", () => {
    const kinds = androidHookKinds();

    expect(kinds.map(({ kind, name, hooksMethods }) => [kind, name, hooksMethods])).toEqual([
      ["java", "Java", true],
      ["native", "native", false],
    ]);
    expect(kinds[0].createManager({} as AgentContext)).toBeInstanceOf(JavaHookManager);
  });
});
