import ObjC from "frida-objc-bridge";
import { ABSTRACT_CLASSES } from "./objcAbstractClasses";
import { classNamed } from "./objcClasses";
import { loadedSubclassIndex } from "./objcSubclasses";

const text = (value: string): ObjC.Object => ObjC.classes.NSString.stringWithString_(value);
const url = (): ObjC.Object => ObjC.classes.NSURL.URLWithString_(text("https://example.org/?a=b"));

// How an app gets an object of the class.
const OBJECTS: Record<string, () => ObjC.Object> = {
  NSArray: () => ObjC.classes.NSArray.arrayWithObject_(text("a")),
  NSAttributedString: () => ObjC.classes.NSAttributedString.alloc().initWithString_(text("a")),
  NSCalendar: () => ObjC.classes.NSCalendar.currentCalendar(),
  NSCharacterSet: () => ObjC.classes.NSCharacterSet.letterCharacterSet(),
  NSData: () => ObjC.classes.NSData.dataWithBytes_length_(Memory.alloc(64), 64),
  NSDate: () => ObjC.classes.NSDate.date(),
  NSDictionary: () => ObjC.classes.NSDictionary.dictionaryWithObject_forKey_(text("a"), text("b")),
  NSFileHandle: () => ObjC.classes.NSFileHandle.fileHandleWithNullDevice(),
  NSHashTable: () => ObjC.classes.NSHashTable.weakObjectsHashTable(),
  NSInputStream: () => ObjC.classes.NSInputStream.inputStreamWithFileAtPath_(text("/dev/null")),
  NSLocale: () => ObjC.classes.NSLocale.currentLocale(),
  NSMapTable: () => ObjC.classes.NSMapTable.strongToStrongObjectsMapTable(),
  NSMutableArray: () => ObjC.classes.NSMutableArray.array(),
  NSMutableAttributedString: () => ObjC.classes.NSMutableAttributedString.alloc().initWithString_(text("a")),
  NSMutableCharacterSet: () => ObjC.classes.NSMutableCharacterSet.letterCharacterSet(),
  NSMutableData: () => ObjC.classes.NSMutableData.data(),
  NSMutableDictionary: () => ObjC.classes.NSMutableDictionary.dictionary(),
  NSMutableOrderedSet: () => ObjC.classes.NSMutableOrderedSet.orderedSet(),
  NSMutableSet: () => ObjC.classes.NSMutableSet.set(),
  NSMutableString: () => ObjC.classes.NSMutableString.string(),
  NSNotification: () => ObjC.classes.NSNotification.notificationWithName_object_(text("a"), NULL),
  NSNumber: () => ObjC.classes.NSNumber.numberWithInt_(1),
  NSOrderedSet: () => ObjC.classes.NSOrderedSet.orderedSet(),
  NSOutputStream: () => ObjC.classes.NSOutputStream.outputStreamToMemory(),
  NSPipe: () => ObjC.classes.NSPipe.pipe(),
  NSPointerArray: () => ObjC.classes.NSPointerArray.weakObjectsPointerArray(),
  NSProcessInfo: () => ObjC.classes.NSProcessInfo.processInfo(),
  NSScanner: () => ObjC.classes.NSScanner.scannerWithString_(text("a")),
  NSSet: () => ObjC.classes.NSSet.setWithObject_(text("a")),
  NSString: () => ObjC.classes.NSString.stringWithString_(text("a")),
  NSTimeZone: () => ObjC.classes.NSTimeZone.localTimeZone(),
  NSURLComponents: () => ObjC.classes.NSURLComponents.componentsWithString_(text("https://example.org")),
  NSURLQueryItem: () => ObjC.classes.NSURLQueryItem.queryItemWithName_value_(text("a"), text("b")),
  NSURLSession: () => ObjC.classes.NSURLSession.sharedSession(),
  NSURLSessionTask: () => ObjC.classes.NSURLSession.sharedSession().dataTaskWithURL_(url()),
  NSUUID: () => ObjC.classes.NSUUID.UUID(),
  UIColor: () => ObjC.classes.UIColor.colorWithRed_green_blue_alpha_(0.1, 0.2, 0.3, 1),
  UIFont: () => ObjC.classes.UIFont.systemFontOfSize_(10),
};

// Classes whose objects are of the class itself.
const CONCRETE: Record<string, () => ObjC.Object> = {
  NSURL: url,
  NSURLRequest: () => ObjC.classes.NSURLRequest.requestWithURL_(url()),
  NSFileManager: () => ObjC.classes.NSFileManager.defaultManager(),
  NSBundle: () => ObjC.classes.NSBundle.mainBundle(),
  NSHTTPCookieStorage: () => ObjC.classes.NSHTTPCookieStorage.sharedHTTPCookieStorage(),
};

describe("ABSTRACT_CLASSES", () => {
  for (const [name, create] of Object.entries(OBJECTS)) {
    it(`has ${name}, whose objects are of a subclass`, () => {
      expect(ABSTRACT_CLASSES.has(name)).toBe(true);
      const object = create();
      expect(object.$className).not.toBe(name);
      expect(object.isKindOfClass_(ObjC.classes[name])).toBeTruthy();
    });
  }

  it("only has classes with subclasses", () => {
    const subclassesOf = loadedSubclassIndex();

    expect([...ABSTRACT_CLASSES].filter((name) => subclassesOf(classNamed(name)!).length === 0)).toEqual([]);
  });

  it("has no class whose objects are of the class itself", () => {
    for (const [name, create] of Object.entries(CONCRETE)) expect([create().$className, ABSTRACT_CLASSES.has(name)]).toEqual([name, false]);
  });
});
