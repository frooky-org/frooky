import Java from "frida-java-bridge";
import { getArtMethodSpec } from "frida-java-bridge/lib/android.js";
import { findArtProblems } from "./artChecks";
import { artVersion } from "./artVersion";
import { hasKnownAccessFlags } from "./javaBridgeWorkarounds";

describe("findArtProblems()", () => {
  it("finds none in the builds of ART that frooky is tested with", () => {
    expect(findArtProblems()).toEqual([]);
  });

  it("says what can happen without a function of ART", () => {
    const symbols: string[] = [];
    const find = (name: string) => {
      symbols.push(name);
      return ptr(1);
    };
    expect(findArtProblems(find)).toEqual([]);
    expect(symbols).toHaveLength(6);

    const problemsWithout = (missing: string) => findArtProblems((name) => (name === missing ? null : ptr(1)));
    expect(problemsWithout(symbols[0])).toEqual(["the first hook can crash the app during a garbage collection"]);
    expect(problemsWithout(symbols[1])).toEqual(["hooks on static methods can get lost"]);
    for (const symbol of symbols.slice(2, 4)) {
      expect(problemsWithout(symbol)).toEqual(["looking for classes can block the app during a garbage collection"]);
    }
    for (const symbol of symbols.slice(4)) {
      expect(problemsWithout(symbol)).toEqual(["installing or removing a hook can crash the app"]);
    }
  });

  it("notices a hook that sees no calls", () => {
    expect(findArtProblems(undefined, () => {})).toEqual(["hooks can miss calls"]);
  });
});

describe("hasKnownAccessFlags()", () => {
  it("notices flags at another place", () => {
    const { offset } = getArtMethodSpec(Java.vm);
    const { accessFlags } = offset;
    expect(hasKnownAccessFlags()).toBe(true);
    for (const by of [-4, 4]) {
      offset.accessFlags = accessFlags + by;
      try {
        expect(hasKnownAccessFlags()).toBe(false);
      } finally {
        offset.accessFlags = accessFlags;
      }
    }
  });
});

describe("artVersion()", () => {
  it("is unknown if the mounts can't be read", () => {
    const fail = () => {
      throw new Error("no such file");
    };
    expect(artVersion(fail)).toBeUndefined();
  });

  it("is the one of the mounted module", () => {
    expect(artVersion()).toMatch(/^\d{9}$/);
    expect(artVersion(() => "21 1 7:0 / /apex/com.android.art@350820300 ro - ext4 /dev/block/loop0 ro\n")).toBe("350820300");
    expect(artVersion(() => "21 1 7:0 / /system ro - ext4 /dev/block/dm-0 ro\n")).toBeUndefined();
  });
});
