import ObjC from "frida-objc-bridge";
import { readersOfObject } from "./objcObjects";

describe("readersOfObject()", () => {
  it("reads each object as its class says, also in turns, and looks up the readers of a class once", () => {
    const { NSArray, NSString, NSURL } = ObjC.classes;
    const text = "https://mas.owasp.org/";
    const url = NSURL.URLWithString_(NSString.stringWithUTF8String_(Memory.allocUtf8String(text)));
    const array = NSArray.arrayWithObject_(url);
    const textOfUrl = () => readersOfObject(url.handle).text!(url.handle, 100);
    const elementsOfArray = () => {
      const elements: string[] = [];
      readersOfObject(array.handle).list!(array.handle, 10, (element) => elements.push(String(element)));
      return elements;
    };

    expect([textOfUrl(), elementsOfArray(), textOfUrl(), elementsOfArray()]).toEqual([
      [text, false],
      [String(url.handle)],
      [text, false],
      [String(url.handle)],
    ]);
    expect(readersOfObject(url.handle)).toBe(readersOfObject(url.handle));
  });
});
