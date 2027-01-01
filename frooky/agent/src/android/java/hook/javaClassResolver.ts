import Java from "frida-java-bridge";
import { runAsHookCode } from "../../../shared/hook/hookCodeGuard";
import type { LookupHandlers } from "../../../shared/hook/watchLookup";
import { classNameCandidates } from "../../../shared/input/inputJavaNames";
import { setTimeoutOnJsThread } from "../../../shared/jsThread";
import { logger } from "../../../shared/logger";
import { logTypeName } from "../../../shared/logTypeName";
import type { NamePattern } from "../../../shared/namePattern";
import { compileClassPattern } from "../../../shared/namePattern";
import { plural } from "../../../shared/utils";
import { useJavaClass } from "../decoders/helpers/javaValues";
import { classObjectOf, enumerateLoadedClassNames, useUninitialized, withClassHandle } from "../javaBridgeWorkarounds";
import { isBootClass } from "../javaTypes";
import { classFactoryOf, useDeclaredClass } from "../javaClassFactories";
import type { DexFile } from "../javaSubclasses";
import { bootDexFiles, classNameToDescriptor, dexFilesOf, findSubtypes } from "../javaSubclasses";
import { dexClassNames, identityHashCode, isAssignableFrom } from "../jni";

export type MethodObserver = (instance: Java.Wrapper, args: any[], returnValue: any) => void;
export type ObserveMethod = (method: Java.Method, methodName: string, observer: MethodObserver) => void;

export type FoundClasses = {
  // The classes and interfaces with the name or the pattern of the hook file.
  types: readonly Java.Wrapper[];
  // Other classes that extend or implement one of `allTypes`.
  subtypes: readonly Java.Wrapper[];
  // Also those that were found before.
  allTypes: readonly Java.Wrapper[];
};

export type ClassLookup = {
  javaClass: string;
  classLoader?: string;
  // Its class if it is found already: then only the implementations are missing.
  knownType?: Java.Wrapper;
  // The names or patterns of the hooked methods.
  methodNames: readonly string[];
  // Whether the code of one of them is in the subclasses or implementations.
  needsSubtypes: (type: Java.Wrapper) => boolean;
};

type Lookup = ClassLookup & {
  names: string[];
  pattern?: NamePattern;
  types: Java.Wrapper[];
  // The types whose subclasses are hooked and all their subclasses, as the DEX files name them, and whether they belong to Android.
  knownTypes: Map<string, boolean>;
  onFound: (found: FoundClasses) => void;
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

  watch(classLookup: ClassLookup, { onFound, markWaiting }: LookupHandlers<FoundClasses>): () => void {
    const { javaClass, classLoader, knownType } = classLookup;
    let matchedOnce = false;
    const lookup: Lookup = {
      ...classLookup,
      names: classNameCandidates(javaClass),
      pattern: javaClass.includes("*") ? compileClassPattern(javaClass) : undefined,
      types: [],
      knownTypes: new Map(),
      matched: new Set(),
      onFound: (found) => {
        matchedOnce = true;
        onFound(found);
      },
    };
    if (knownType) this.recordType(lookup, knownType);
    else logger.debug(`Waiting for Java class '${logTypeName(javaClass)}'${classLoader ? ` from class loader '${logTypeName(classLoader)}'` : ""}.`);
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

    this.matchNames(
      active.map(({ lookup }) => lookup).filter(({ pattern }) => !pattern),
      existingLoaders,
    );
    const patterns = active.filter(({ lookup }) => lookup.pattern && !lookup.classLoader && this.lookups.has(lookup));
    for (const targetReadyLookup of batch) if (!patterns.includes(targetReadyLookup)) targetReadyLookup.done();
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
    return this.resolve(() => useDeclaredClass(classFactoryOf(loader), javaClass));
  }

  // The hook file doesn't name it, so its static initializer doesn't run before the app uses the class.
  private useSubtype(className: string, loader: Java.Wrapper | null): Java.Wrapper | null {
    return this.resolve(() => useUninitialized(classFactoryOf(loader), className));
  }

  private resolve(use: () => Java.Wrapper): Java.Wrapper | null {
    const tid = Process.getCurrentThreadId();
    this.resolvingDepth.set(tid, (this.resolvingDepth.get(tid) ?? 0) + 1);
    try {
      return use();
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

  private isNew({ matched }: Lookup, javaClass: Java.Wrapper): boolean {
    // Two class loaders can each have a class of this name.
    const key = `${javaClass.$className}@${withClassHandle(javaClass, identityHashCode)}`;
    if (matched.has(key)) return false;
    matched.add(key);
    return true;
  }

  // Whether the type is new.
  private recordType(lookup: Lookup, type: Java.Wrapper): boolean {
    if (!this.isNew(lookup, type)) return false;
    lookup.types.push(type);
    if (!lookup.needsSubtypes(type)) return true;
    const isBoot = runAsHookCode(() => isBootClass(type));
    lookup.knownTypes.set(classNameToDescriptor(String(type.$className)), isBoot);
    return true;
  }

  private useInLoaders(lookup: Lookup, loaders: Java.Wrapper[]): Java.Wrapper | null {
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

  // The classes that the hook files name, and then the subclasses of all of them in one search.
  private matchNames(lookups: Lookup[], existingLoaders: () => Java.Wrapper[]): void {
    const types = new Map<Lookup, Java.Wrapper[]>();
    for (const lookup of lookups) {
      if (lookup.types.length > 0) continue;
      const type = (lookup.classLoader ? null : this.use(lookup.javaClass)) ?? this.useInLoaders(lookup, existingLoaders());
      if (type && this.recordType(lookup, type)) types.set(lookup, [type]);
    }
    const subtypes = this.subtypesOf(lookups, existingLoaders);
    for (const lookup of lookups) {
      // A known type is reported in any case: its hooks wait for the subclasses.
      this.report(lookup, types.get(lookup) ?? [], subtypes.get(lookup) ?? [], lookup.knownType !== undefined);
    }
  }

  // Of the types that each lookup has found so far. `loaders` are the ones to search, with Android's own classes for existing loaders.
  private subtypesOf(lookups: readonly Lookup[], loaders: () => readonly Java.Wrapper[], areExisting = true): Map<Lookup, Java.Wrapper[]> {
    const found = new Map<Lookup, Java.Wrapper[]>();
    const searched = lookups.filter(({ knownTypes }) => knownTypes.size > 0);
    for (const classLoader of new Set(searched.map((lookup) => lookup.classLoader))) {
      const together = searched.filter((lookup) => lookup.classLoader === classLoader);
      const dexFilesToSearch = (): DexFile[] =>
        classLoader
          ? loaders()
              .filter((loader) => this.isInstanceOf(loader, classLoader))
              .flatMap(dexFilesOf)
          : [...(areExisting ? bootDexFiles() : []), ...loaders().flatMap(dexFilesOf)];
      try {
        runAsHookCode(() => this.searchTogether(together, dexFilesToSearch(), found));
      } catch (e) {
        logger.warn(`Couldn't search for subclasses and implementations, so hooks on them can be missing: ${e}`);
      }
    }
    return found;
  }

  private searchTogether(lookups: readonly Lookup[], dexFiles: readonly DexFile[], found: Map<Lookup, Java.Wrapper[]>): void {
    const queries = lookups.map(({ knownTypes, methodNames }) => ({ types: knownTypes, methodNames }));
    for (const [i, { types, candidates }] of findSubtypes(queries, dexFiles).entries()) {
      const lookup = lookups[i];
      for (const [descriptor, isBoot] of types) lookup.knownTypes.set(descriptor, isBoot);
      const typeNames = new Set(lookup.types.map(({ $className }) => String($className)));
      const subtypes = candidates.flatMap(({ className, loader }) => {
        if (typeNames.has(className)) return [];
        const subtype = this.useSubtype(className, loader);
        return subtype && this.extendsType(lookup, subtype) && this.isNew(lookup, subtype) ? [subtype] : [];
      });
      found.set(lookup, subtypes);
    }
  }

  // Another class loader can have an unrelated class with the name of the type.
  private extendsType({ types }: Lookup, subtype: Java.Wrapper): boolean {
    return withClassHandle(subtype, (subclassRef) =>
      types.some((type) => withClassHandle(type, (classRef) => isAssignableFrom(subclassRef, classRef))),
    );
  }

  private report(lookup: Lookup, types: Java.Wrapper[], subtypes: Java.Wrapper[], always = false): void {
    // The hooks of another lookup can run code of the app that removes this one.
    if (!this.lookups.has(lookup)) return;
    if (always || types.length > 0 || subtypes.length > 0) lookup.onFound({ types, subtypes, allTypes: lookup.types });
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

    const lookups = [...this.lookups].filter(({ classLoader }) => !classLoader);
    this.matchNamesInNewLoader(
      lookups.filter(({ pattern }) => !pattern),
      loader,
    );
    this.matchPatterns(
      lookups.filter(({ pattern }) => pattern),
      [loader],
      false,
    );
  }

  private matchNamesInNewLoader(lookups: Lookup[], loader: Java.Wrapper): void {
    const types = new Map<Lookup, Java.Wrapper[]>();
    for (const lookup of lookups) {
      const type = lookup.types.length === 0 ? this.use(lookup.javaClass, loader) : null;
      if (type && this.recordType(lookup, type)) types.set(lookup, [type]);
    }
    const subtypes = this.subtypesOf(lookups, () => [loader], false);
    for (const lookup of lookups) this.report(lookup, types.get(lookup) ?? [], subtypes.get(lookup) ?? []);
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

    const types = new Map<Lookup, Java.Wrapper[]>();
    for (const lookup of patternLookups) {
      const matched: Java.Wrapper[] = [];
      for (const [name, loader] of candidates) {
        if (!lookup.pattern!.test(name)) continue;
        const type = this.use(name, loader);
        if (!type) logger.debug(`Failed to resolve matched Java class '${logTypeName(name)}'.`);
        else if (this.recordType(lookup, type)) matched.push(type);
      }
      types.set(lookup, matched);
      if (matched.length > 0) {
        logger.debug(`${plural(matched.length, "Java class", "Java classes")} matching wildcard pattern '${lookup.javaClass}' resolved.`);
      }
    }
    const subtypes = this.subtypesOf(patternLookups, () => loaders, includeLoaded);
    for (const lookup of patternLookups) this.report(lookup, types.get(lookup)!, subtypes.get(lookup) ?? []);
  }

  private classNamesOf(loader: Java.Wrapper): string[] {
    try {
      const baseDexClassLoader = useJavaClass("dalvik.system.BaseDexClassLoader");
      if (!baseDexClassLoader.class.isInstance(loader)) return [];
      const dexFileClass = useJavaClass("dalvik.system.DexFile");
      const names: string[] = [];
      for (const element of Java.cast(loader, baseDexClassLoader).pathList.value.dexElements.value) {
        // Null if the app has closed the file.
        const cookie = element.dexFile.value?.mCookie.value as Java.Wrapper | null | undefined;
        if (cookie) for (const name of dexClassNames(dexFileClass, cookie)) names.push(name);
      }
      return names;
    } catch (e) {
      logger.warn(`Failed to list the classes of class loader ${logTypeName(loader.$className)}: ${e}`);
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
    for (const lookup of [...this.lookups]) {
      if (lookup.classLoader !== classLoader) continue;
      const isType = lookup.pattern ? lookup.pattern.test(name) : lookup.names.includes(name);
      if (!isType && !(lookup.knownTypes.size > 0 && lookup.types.some((type) => Boolean(classObjectOf(type).isAssignableFrom(loadedClass)))))
        continue;
      const [className, definingLoader] = [loadedClass.getName(), loadedClass.getClassLoader()];
      const javaClassWrapper = isType ? this.use(className, definingLoader) : this.useSubtype(className, definingLoader);
      if (!javaClassWrapper) return;
      logger.debug(`Java class '${logTypeName(name)}' loaded by class loader '${logTypeName(classLoader)}'.`);
      if (isType ? this.recordType(lookup, javaClassWrapper) : this.isNew(lookup, javaClassWrapper)) {
        this.report(lookup, isType ? [javaClassWrapper] : [], isType ? [] : [javaClassWrapper]);
      }
    }
  }
}
