import Java from "frida-java-bridge";
import type { LookupHandlers } from "../../../shared/hook/watchLookup";
import { classNameCandidates } from "../../../shared/input/inputJavaNames";
import { setTimeoutOnJsThread } from "../../../shared/jsThread";
import { logger } from "../../../shared/logger";
import { logTypeName } from "../../../shared/logTypeName";
import type { NamePattern } from "../../../shared/namePattern";
import { compileClassPattern } from "../../../shared/namePattern";
import { plural } from "../../../shared/utils";
import { useJavaClass } from "../decoders/helpers/javaValues";
import { enumerateLoadedClassNames, withClassHandle } from "../javaBridgeWorkarounds";
import { classFactoryOf, useDeclaredClass } from "../javaClassFactories";
import { classNameToDescriptor, dexSubtypesInLoaders, loadedSubtypesOf } from "../javaSubclasses";
import { dexClassNames, identityHashCode, isSameObject, JAVA_OBJECT } from "../jni";

export type MethodObserver = (instance: Java.Wrapper, args: any[], returnValue: any) => void;
export type ObserveMethod = (method: Java.Method, methodName: string, observer: MethodObserver) => void;

export type WatchClassOptions = {
  includeSubclasses?: boolean;
  methodMatcher?: (dexMethodName: string) => boolean;
  baseClassNames?: Set<string>;
};

type Lookup = {
  javaClass: string;
  names: string[];
  pattern?: NamePattern;
  classLoader?: string;
  includeSubclasses: boolean;
  methodMatcher?: (dexMethodName: string) => boolean;
  baseClassNames?: Set<string>;
  baseClasses: Java.Wrapper[];
  knownDescriptors: Set<string>;
  onFound: (classes: Java.Wrapper[]) => void;
  matched: Set<string>;
};

type TargetReadyLookup = { lookup: Lookup; done: () => void };

// Subclasses are watched explicitly because `new PathClassLoader(...)` does not trigger a hook on the
// BaseDexClassLoader super constructor.
const LOADER_CLASSES = [
  "dalvik.system.BaseDexClassLoader",
  "dalvik.system.PathClassLoader",
  "dalvik.system.DexClassLoader",
  "dalvik.system.InMemoryDexClassLoader",
  "dalvik.system.DelegateLastClassLoader",
];

export class JavaClassResolver {
  private readonly lookups = new Set<Lookup>();
  // Watched loader constructors call each other; deduplicate loaders using their ClassFactory's retained reference.
  private readonly seenLoaders = new Map<number, Java.Wrapper[]>();
  private watchingNewLoaders = false;
  private readonly watchedLoaderClasses = new Map<string, Java.Wrapper | null>();
  // Per-thread depth of active lookups so a thread ignores observed loader calls it triggered itself.
  private readonly resolvingDepth = new Map<number, number>();
  private targetReadyLookups: TargetReadyLookup[] = [];

  constructor(
    private readonly observe: ObserveMethod,
    private readonly targetReady: () => Promise<void>,
  ) {}

  findImmediate(javaClass: string, classLoader?: string): Java.Wrapper | null {
    if (javaClass.includes("*") || classLoader) return null;
    const javaClassWrapper = this.use(javaClass);
    if (javaClassWrapper) logger.debug(`Java class '${logTypeName(javaClass)}' resolved.`);
    return javaClassWrapper;
  }

  watch(
    javaClass: string,
    classLoader: string | undefined,
    { onFound, markWaiting }: LookupHandlers<Java.Wrapper[]>,
    options?: WatchClassOptions,
  ): () => void {
    const pattern = javaClass.includes("*") ? compileClassPattern(javaClass) : undefined;
    let matchedOnce = false;
    const lookup: Lookup = {
      javaClass,
      names: classNameCandidates(javaClass),
      pattern,
      classLoader,
      includeSubclasses: Boolean(options?.includeSubclasses),
      methodMatcher: options?.methodMatcher,
      baseClassNames: options?.baseClassNames,
      baseClasses: [],
      knownDescriptors: new Set(),
      matched: new Set(),
      onFound: (classes) => {
        matchedOnce = true;
        onFound(classes);
      },
    };

    logger.debug(`Waiting for Java class '${logTypeName(javaClass)}'${classLoader ? ` from class loader '${logTypeName(classLoader)}'` : ""}.`);
    this.lookups.add(lookup);
    this.lookUpAtTargetReady({ lookup, done: markWaiting });
    return () => {
      if (!this.lookups.delete(lookup)) return;
      if (!matchedOnce) logger.debug(`Stopped waiting for Java class '${logTypeName(javaClass)}'.`);
      markWaiting();
    };
  }

  private lookUpAtTargetReady(targetReadyLookup: TargetReadyLookup): void {
    this.targetReadyLookups.push(targetReadyLookup);
    if (this.targetReadyLookups.length > 1) return;
    // In spawn mode this runs while TargetReady holds back the main thread, installing hooks before app code runs.
    void this.targetReady().then(() => {
      const batch = this.targetReadyLookups;
      this.targetReadyLookups = [];
      this.lookUpInExistingLoaders(batch);
    });
  }

  private lookUpInExistingLoaders(batch: TargetReadyLookup[]): void {
    const active = batch.filter(({ lookup }) => this.lookups.has(lookup));
    let loaders: Java.Wrapper[] | undefined;
    const existingLoaders = () => (loaders ??= this.existingLoaders());
    if (active.length > 0) this.watchNewLoaders();
    for (const classLoader of new Set(active.map(({ lookup }) => lookup.classLoader))) {
      if (classLoader) this.watchLoaderClass(classLoader, existingLoaders);
    }

    const patterns: TargetReadyLookup[] = [];
    for (const targetReadyLookup of batch) {
      const { lookup, done } = targetReadyLookup;
      if (lookup.pattern && !lookup.classLoader && this.lookups.has(lookup)) {
        patterns.push(targetReadyLookup);
        continue;
      }
      if (!lookup.pattern && this.lookups.has(lookup)) {
        if (lookup.includeSubclasses) this.findWithSubclasses(lookup, existingLoaders());
        else this.findInLoaders(lookup, existingLoaders());
      }
      done();
    }
    if (patterns.length === 0) return;
    // Defer off the app thread that reached targetReady because pattern matching scans all class names.
    setTimeoutOnJsThread(() => {
      const lookups = patterns.map(({ lookup }) => lookup).filter((lookup) => this.lookups.has(lookup));
      this.matchPatterns(lookups, existingLoaders(), true);
      for (const { done } of patterns) done();
    }, 0);
  }

  private isResolving(): boolean {
    return this.resolvingDepth.has(Process.getCurrentThreadId());
  }

  private use(javaClass: string, loader: Java.Wrapper | null = null): Java.Wrapper | null {
    const tid = Process.getCurrentThreadId();
    this.resolvingDepth.set(tid, (this.resolvingDepth.get(tid) ?? 0) + 1);
    try {
      return useDeclaredClass(classFactoryOf(loader), javaClass);
    } catch (_) {
      return null;
    } finally {
      const depth = (this.resolvingDepth.get(tid) ?? 1) - 1;
      if (depth > 0) this.resolvingDepth.set(tid, depth);
      else this.resolvingDepth.delete(tid);
    }
  }

  existingLoaders(): Java.Wrapper[] {
    try {
      return Java.enumerateClassLoadersSync();
    } catch (e) {
      logger.warn(`Failed to list the class loaders: ${e}`);
      return [];
    }
  }

  private isInstanceOf(loader: Java.Wrapper, classLoader: string): boolean {
    const loaderClass = this.watchedLoaderClasses.get(classLoader);
    return !!loaderClass && loaderClass.class.isInstance(loader);
  }

  private recordBaseClass(lookup: Lookup, wrapper: Java.Wrapper): void {
    const className = String(wrapper.$className);
    lookup.baseClassNames?.add(className);
    // Every class is a subclass of it.
    if (className === JAVA_OBJECT) return;
    const isRecorded = withClassHandle(wrapper, (b) => lookup.baseClasses.some((existing) => withClassHandle(existing, (a) => isSameObject(a, b))));
    if (!isRecorded) lookup.baseClasses.push(wrapper);
    lookup.knownDescriptors.add(classNameToDescriptor(className));
  }

  private firstInLoaders(lookup: Lookup, loaders: Java.Wrapper[]): Java.Wrapper | null {
    for (const loader of loaders) {
      if (lookup.classLoader && !this.isInstanceOf(loader, lookup.classLoader)) continue;
      const javaClassWrapper = this.use(lookup.javaClass, loader);
      if (javaClassWrapper) {
        logger.debug(`Java class '${logTypeName(lookup.javaClass)}' resolved in class loader ${logTypeName(loader.$className)}.`);
        return javaClassWrapper;
      }
    }
    return null;
  }

  private findInLoaders(lookup: Lookup, loaders: Java.Wrapper[]): void {
    const javaClassWrapper = this.firstInLoaders(lookup, loaders);
    if (javaClassWrapper) lookup.onFound([javaClassWrapper]);
  }

  private findWithSubclasses(lookup: Lookup, loaders: Java.Wrapper[]): void {
    const baseWrapper = (!lookup.classLoader ? this.use(lookup.javaClass) : null) ?? this.firstInLoaders(lookup, loaders);
    if (!baseWrapper) return;
    this.recordBaseClass(lookup, baseWrapper);
    this.foundMatches(lookup, [baseWrapper, ...this.resolveSubtypes(lookup, loaders, true)]);
  }

  private resolveSubtypes(lookup: Lookup, loaders: Java.Wrapper[], includeLoaded: boolean): Java.Wrapper[] {
    if (lookup.knownDescriptors.size === 0) return [];
    const { classLoader } = lookup;
    const targetLoaders = classLoader ? loaders.filter((loader) => this.isInstanceOf(loader, classLoader)) : loaders;
    const candidates = new Map<string, Java.Wrapper | null>();

    if (includeLoaded && lookup.baseClasses.length > 0) {
      for (const loaded of loadedSubtypesOf(lookup.baseClasses)) {
        if (lookup.classLoader && (!loaded.loader || !this.isInstanceOf(loaded.loader, lookup.classLoader))) continue;
        lookup.knownDescriptors.add(loaded.descriptor);
        if (!candidates.has(loaded.className)) candidates.set(loaded.className, loaded.loader);
      }
    }

    const dexScan = dexSubtypesInLoaders(targetLoaders, lookup.knownDescriptors, lookup.methodMatcher);
    for (const descriptor of dexScan.allDescriptors) lookup.knownDescriptors.add(descriptor);
    for (const subtype of dexScan.matching) {
      if (!candidates.has(subtype.className)) candidates.set(subtype.className, subtype.loader);
    }

    const resolved: Java.Wrapper[] = [];
    for (const [name, loader] of candidates) {
      const wrapper = this.use(name, loader);
      if (wrapper) resolved.push(wrapper);
    }
    return resolved;
  }

  private foundMatches(lookup: Lookup, classes: Java.Wrapper[]): void {
    const newClasses = classes.filter((javaClass) => {
      const key = `${javaClass.$className}@${withClassHandle(javaClass, identityHashCode)}`;
      if (lookup.matched.has(key)) return false;
      lookup.matched.add(key);
      return true;
    });
    if (newClasses.length > 0) lookup.onFound(newClasses);
  }

  private watchNewLoaders(): void {
    if (this.watchingNewLoaders) return;
    this.watchingNewLoaders = true;
    for (const loaderClass of LOADER_CLASSES) {
      const wrapper = this.use(loaderClass);
      if (!wrapper) {
        logger.debug(`Class loader class '${loaderClass}' not found, not watched.`);
        continue;
      }
      try {
        for (const constructor of wrapper.$init.overloads) {
          this.observe(constructor, "$init", (loader) => this.onNewLoader(loader));
        }
      } catch (e) {
        logger.warn(`Failed to watch new instances of ${loaderClass}, classes in them are not found: ${e}`);
      }
    }
  }

  private seenBefore(loader: Java.Wrapper): boolean {
    const hashCode = useJavaClass("java.lang.System").identityHashCode(loader) as number;
    const seen = this.seenLoaders.get(hashCode) ?? [];
    if (seen.some((seenLoader) => seenLoader.$isSameObject(loader))) return true;
    const factoryLoader = classFactoryOf(loader).loader;
    if (factoryLoader) this.seenLoaders.set(hashCode, [...seen, factoryLoader]);
    return false;
  }

  // Match synchronously on the creating thread so hooks are installed before the app uses the new class loader.
  private onNewLoader(loader: Java.Wrapper): void {
    if (this.isResolving() || this.lookups.size === 0 || this.seenBefore(loader)) return;

    const patternLookups: Lookup[] = [];
    for (const lookup of [...this.lookups]) {
      if (lookup.classLoader) continue;
      if (lookup.pattern) {
        patternLookups.push(lookup);
        continue;
      }
      if (lookup.includeSubclasses) {
        const classes: Java.Wrapper[] = [];
        if (lookup.baseClasses.length === 0) {
          const baseWrapper = this.use(lookup.javaClass, loader);
          if (baseWrapper) {
            this.recordBaseClass(lookup, baseWrapper);
            classes.push(baseWrapper);
          }
        }
        if (lookup.knownDescriptors.size > 0) {
          classes.push(...this.resolveSubtypes(lookup, [loader], false));
        }
        if (classes.length > 0) this.foundMatches(lookup, classes);
        continue;
      }
      this.findInLoaders(lookup, [loader]);
    }
    this.matchPatterns(patternLookups, [loader], false);
  }

  // Not Java.enumerateMethods(): it only lists loaded classes, and its `*` also matches dots. The dex files also name the
  // classes the app hasn't used yet, so they are hooked before their first call.
  private matchPatterns(patternLookups: Lookup[], loaders: Java.Wrapper[], includeLoaded: boolean): void {
    if (patternLookups.length === 0) return;

    const patterns = patternLookups.map(({ pattern }) => pattern!);
    const matching = (names: string[]) => names.filter((name) => patterns.some((pattern) => pattern.test(name)));
    const candidates = new Map<string, Java.Wrapper | null>();
    if (includeLoaded) {
      for (const name of matching(enumerateLoadedClassNames())) candidates.set(name, null);
    }
    for (const loader of loaders) {
      for (const name of matching(this.classNamesOf(loader))) {
        if (!candidates.get(name)) candidates.set(name, loader);
      }
    }

    for (const lookup of patternLookups) {
      // An earlier lookup's hook installation can run app code and cancel or finish this lookup.
      if (!this.lookups.has(lookup)) continue;
      const classes: Java.Wrapper[] = [];
      for (const [name, loader] of candidates) {
        if (!lookup.pattern!.test(name)) continue;
        const javaClassWrapper = this.use(name, loader);
        if (javaClassWrapper) {
          classes.push(javaClassWrapper);
          if (lookup.includeSubclasses) this.recordBaseClass(lookup, javaClassWrapper);
        } else {
          logger.debug(`Failed to resolve matched Java class '${logTypeName(name)}'.`);
        }
      }
      if (lookup.includeSubclasses && lookup.knownDescriptors.size > 0) {
        classes.push(...this.resolveSubtypes(lookup, loaders, includeLoaded));
      }
      if (classes.length === 0) continue;
      logger.debug(`${plural(classes.length, "Java class", "Java classes")} matching wildcard pattern '${lookup.javaClass}' resolved.`);
      this.foundMatches(lookup, classes);
    }
  }

  private classNamesOf(loader: Java.Wrapper): string[] {
    try {
      const baseDexClassLoader = useJavaClass("dalvik.system.BaseDexClassLoader");
      if (!baseDexClassLoader.class.isInstance(loader)) return [];
      const dexFileClass = useJavaClass("dalvik.system.DexFile");
      const names: string[] = [];
      for (const element of Java.cast(loader, baseDexClassLoader).pathList.value.dexElements.value) {
        const dexFile = element.dexFile.value;
        if (dexFile !== null) for (const name of dexClassNames(dexFileClass, dexFile.mCookie.value)) names.push(name);
      }
      return names;
    } catch (e) {
      logger.debug(`Failed to list the classes of class loader ${logTypeName(loader.$className)}: ${e}`);
      return [];
    }
  }

  private watchLoaderClass(classLoader: string, existingLoaders: () => Java.Wrapper[]): void {
    if (this.watchedLoaderClasses.has(classLoader)) return;
    const loaderClass = this.use(classLoader) ?? this.findInEveryLoader(classLoader, existingLoaders());
    this.watchedLoaderClasses.set(classLoader, loaderClass);
    if (!loaderClass) {
      logger.warn(`Class loader '${logTypeName(classLoader)}' not found. Its classes are not hooked.`);
      return;
    }
    try {
      this.observe(this.mostDerivedLoadClass(loaderClass), "loadClass", (loader, args, loadedClass) =>
        this.onLoadClass(classLoader, loader, args, loadedClass),
      );
    } catch (e) {
      logger.warn(`Failed to watch class loader '${logTypeName(classLoader)}': ${e}`);
    }
  }

  private findInEveryLoader(javaClass: string, loaders: Java.Wrapper[]): Java.Wrapper | null {
    for (const loader of loaders) {
      const javaClassWrapper = this.use(javaClass, loader);
      if (javaClassWrapper) return javaClassWrapper;
    }
    return null;
  }

  private mostDerivedLoadClass(loaderClass: Java.Wrapper): Java.Method {
    const stringClass = useJavaClass("java.lang.String").class;
    for (let javaClass = loaderClass.class; javaClass !== null; javaClass = javaClass.getSuperclass()) {
      try {
        javaClass.getDeclaredMethod("loadClass", Java.array("java.lang.Class", [stringClass]));
      } catch (_) {
        continue;
      }
      const declaringClass = this.use(javaClass.getName(), javaClass.getClassLoader());
      if (!declaringClass) break;
      return declaringClass.loadClass.overload("java.lang.String");
    }
    throw new Error(`'${logTypeName(loaderClass.$className)}' has no loadClass(String)`);
  }

  private onLoadClass(classLoader: string, loader: Java.Wrapper, args: any[], loadedClass: Java.Wrapper | null): void {
    if (this.isResolving() || loadedClass === null || !this.isInstanceOf(loader, classLoader)) return;
    const name = String(args[0]);
    let javaClassWrapper: Java.Wrapper | null | undefined;
    for (const lookup of [...this.lookups]) {
      if (lookup.classLoader !== classLoader) continue;
      const matchesBase = lookup.pattern ? lookup.pattern.test(name) : lookup.names.includes(name);
      const matchesSub =
        !matchesBase && lookup.includeSubclasses && lookup.baseClasses.some((base) => Boolean(base.class.isAssignableFrom(loadedClass)));
      if (!matchesBase && !matchesSub) continue;
      javaClassWrapper ??= this.use(loadedClass.getName(), loadedClass.getClassLoader());
      if (!javaClassWrapper) return;
      if (matchesBase && lookup.includeSubclasses) this.recordBaseClass(lookup, javaClassWrapper);
      logger.debug(`Java class '${logTypeName(name)}' loaded by class loader '${logTypeName(classLoader)}'.`);
      if (lookup.pattern || lookup.includeSubclasses) this.foundMatches(lookup, [javaClassWrapper]);
      else lookup.onFound([javaClassWrapper]);
    }
  }
}
