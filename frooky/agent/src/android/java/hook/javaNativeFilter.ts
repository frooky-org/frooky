import Java from "frida-java-bridge";
import { compileCModule } from "../../../shared/gum/cModule";
import type { CallerFilter } from "../../../shared/frookySettings";
import type { CallerMatcher } from "../../../shared/hook/callerFilter";
import { compileCallerFilter } from "../../../shared/hook/callerFilter";
import type { CallCounts } from "../../../shared/hook/retiredCalls";
import { logger } from "../../../shared/logger";
import { nativeEntryOf, setNativeEntry } from "../javaBridgeWorkarounds";
import { onMethodNamesChanged } from "../javaCallerFilter";
import { throwableIds } from "../jni";

// Checks in C whether a hook records the call of a Java method, before the bridge wraps the object and its arguments for JavaScript.
// First by the object, as an inherited method also runs for other classes, then by the callerFilter, which needs the stack. A call that
// all hooks drop goes right on to the original method, without the JavaScript lock.
//
// ART calls the replacement of a hooked method through its JNI entry. An entry of frooky's own (writeEntry()) saves the registers with
// the arguments and calls enter(). It returns the entry of the bridge for a call that JavaScript has to see, also if a method on the
// stack isn't known yet: JavaScript then reads its name, and reports it here (javaCallerFilter.ts).
const SOURCE = `
#include <glib.h>
#include <gum/gumtls.h>

typedef union { guint8 z; gint8 b; guint16 c; gint16 s; gint32 i; gint64 j; gfloat f; gdouble d; gpointer l; guint64 raw; } Value;

typedef struct {
  guint32 mask; /* of the slots, their number - 1 */
  guint32 count;
  struct { guint64 method; guint64 hooks; } slots[1];
} Table;

typedef struct {
  gpointer js_entry;
  gpointer method;
  gpointer holder;
  const gchar * shorty; /* the return type, then those of the parameters */
  guint64 hooks; /* a bit for each hook */
  guint64 filtered_hooks; /* those with a callerFilter, which have the lowest bits */
  guint64 negated;
  Table ** table; /* shared by the methods with the same filters */
  gpointer * receivers; /* for each hook the class whose objects it records, or NULL for all, or NULL if no hook has one */
  gint64 filtered;
  gint in_flight;
  gint finished;
  guint is_static;
} Method;

extern gpointer throwable_class;
extern gpointer throwable_init;
extern gpointer throwable_backtrace;

#if defined (__aarch64__)
# define GPR_COUNT 8
#else
# define GPR_COUNT 6
#endif
#define FPR_COUNT 8

typedef struct { Value gpr[GPR_COUNT]; Value fpr[FPR_COUNT]; } Registers;

#define JNI(env, index) (((gpointer *) *(gpointer *) (env))[index])
#define CHUNK 32
#define ADDRESS_MASK 0xffffffffffffULL

static GumTlsKey capturing;

void init (void) { capturing = gum_tls_key_new (); }
void finalize (void) { gum_tls_key_free (capturing); }

static guint slot_of (guint64 method, guint mask) { return (guint) ((method >> 3) * 0x9e3779b97f4a7c15ULL >> 32) & mask; }

static void barrier (void) {
#if !defined (__TINYC__)
  __atomic_thread_fence (__ATOMIC_SEQ_CST);
#elif defined (__aarch64__)
  __asm__ __volatile__ ("dmb ish" : : : "memory");
#else
  __asm__ __volatile__ ("mfence" : : : "memory");
#endif
}

/* Only JavaScript calls it, which holds its lock. The method comes last, so that a reader never sees it without its hooks. */
void add_method (Table * t, guint64 method, guint64 hooks) {
  guint i = slot_of (method, t->mask);
  while (t->slots[i].method != 0 && t->slots[i].method != method)
    i = (i + 1) & t->mask;
  t->slots[i].hooks = hooks;
  barrier ();
  if (t->slots[i].method == 0) {
    *(volatile guint64 *) &t->slots[i].method = method;
    t->count++;
  }
}

void set_table (Table ** shared, Table * t) {
  barrier ();
  *(Table * volatile *) shared = t;
}

static gboolean find_hooks (Table * t, guint64 method, guint64 * hooks) {
  guint i = slot_of (method, t->mask);
  guint64 found;
  while ((found = *(volatile guint64 *) &t->slots[i].method) != 0) {
    if (found == method) {
      barrier ();
      *hooks |= t->slots[i].hooks;
      return TRUE;
    }
    i = (i + 1) & t->mask;
  }
  return FALSE;
}

/* The hooks that record calls on this object. */
static guint64 hooks_of_object (Method * m, gpointer env, gpointer object) {
  guint64 hooks = m->hooks;
  if (m->receivers == NULL)
    return hooks;
  for (guint i = 0; (hooks >> i) != 0; i++) {
    gpointer receiver = m->receivers[i];
    if (receiver != NULL && !((guint8 (*) (gpointer, gpointer, gpointer)) JNI (env, 32)) (env, object, receiver))
      hooks &= ~((guint64) 1 << i);
  }
  return hooks;
}

/* Whether the callers are of interest to none of these hooks. FALSE also if that isn't known. */
static gboolean is_dropped_by_callers (Method * m, gpointer env, guint64 wanted) {
  Table * t = *(Table * volatile *) m->table;
  gpointer throwable, backtrace = NULL, methods = NULL;
  guint64 hooks = 0;
  gboolean known = FALSE;

  barrier ();
  gum_tls_key_set_value (capturing, env);
  throwable = ((gpointer (*) (gpointer, gpointer, gpointer, Value *)) JNI (env, 30)) (env, throwable_class, throwable_init, NULL);
  gum_tls_key_set_value (capturing, NULL);
  if (((guint8 (*) (gpointer)) JNI (env, 228)) (env)) {
    ((void (*) (gpointer)) JNI (env, 17)) (env);
    throwable = NULL;
  }
  if (throwable != NULL)
    backtrace = ((gpointer (*) (gpointer, gpointer, gpointer)) JNI (env, 95)) (env, throwable, throwable_backtrace);
  if (backtrace != NULL)
    methods = ((gpointer (*) (gpointer, gpointer, gint32)) JNI (env, 173)) (env, backtrace, 0);
  if (methods != NULL) {
    gint32 count = ((gint32 (*) (gpointer, gpointer)) JNI (env, 171)) (env, methods) / 2;
    gint64 chunk[CHUNK];
    known = count > 0;
    /* The first one is the hooked method itself. */
    for (gint32 start = 1; known && start < count; start += CHUNK) {
      gint32 length = MIN (CHUNK, count - start);
      ((void (*) (gpointer, gpointer, gint32, gint32, gint64 *)) JNI (env, 204)) (env, methods, start, length, chunk);
      for (gint32 i = 0; known && i != length; i++)
        known = find_hooks (t, (guint64) chunk[i] & ADDRESS_MASK, &hooks);
    }
  }
  if (methods != NULL) ((void (*) (gpointer, gpointer)) JNI (env, 23)) (env, methods);
  if (backtrace != NULL) ((void (*) (gpointer, gpointer)) JNI (env, 23)) (env, backtrace);
  if (throwable != NULL) ((void (*) (gpointer, gpointer)) JNI (env, 23)) (env, throwable);
  barrier ();
  /* Another table: an address in the one above may belong to another method by now. */
  return known && ((hooks ^ m->negated) & wanted) == 0 && t == *(Table * volatile *) m->table;
}

/* Whether no hook records the call. FALSE also if that isn't known. */
static gboolean is_dropped (Method * m, gpointer env, gpointer object) {
  guint64 hooks = hooks_of_object (m, env, object);
  return hooks == 0 || ((hooks & ~m->filtered_hooks) == 0 && is_dropped_by_callers (m, env, hooks));
}

static void call_original (Method * m, Registers * r, Value * stack) {
  gpointer env = r->gpr[0].l;
  gpointer receiver = r->gpr[1].l;
  Value args[256];
  guint gpr = 2, fpr = 0, count = 0, type;
  const gchar * types = "LZBCSIJFDV";
  gpointer call;

  for (const gchar * p = m->shorty + 1; *p != 0; p++) {
    if (*p == 'F' || *p == 'D')
      args[count++] = fpr != FPR_COUNT ? r->fpr[fpr++] : *stack++;
    else
      args[count++] = gpr != GPR_COUNT ? r->gpr[gpr++] : *stack++;
  }
  for (type = 0; types[type] != m->shorty[0]; type++);
  /* The bridge does the same: it knows a call from the replacement by the frame on top, and lets it run the original method. */
  call = JNI (env, (m->is_static ? 116 : 66) + 3 * type);

#define CALL(T) (m->is_static \\
    ? ((T (*) (gpointer, gpointer, gpointer, Value *)) call) (env, receiver, m->method, args) \\
    : ((T (*) (gpointer, gpointer, gpointer, gpointer, Value *)) call) (env, receiver, m->holder, m->method, args))
  switch (m->shorty[0]) {
    case 'V': CALL (void); break;
    case 'L': { gpointer v = CALL (gpointer); r->gpr[0].l = v; break; }
    case 'Z': { guint8 v = CALL (guint8); r->gpr[0].raw = v; break; }
    case 'B': { gint8 v = CALL (gint8); r->gpr[0].j = v; break; }
    case 'C': { guint16 v = CALL (guint16); r->gpr[0].raw = v; break; }
    case 'S': { gint16 v = CALL (gint16); r->gpr[0].j = v; break; }
    case 'I': { gint32 v = CALL (gint32); r->gpr[0].j = v; break; }
    case 'J': { gint64 v = CALL (gint64); r->gpr[0].j = v; break; }
    case 'F': { gfloat v = CALL (gfloat); r->fpr[0].raw = 0; r->fpr[0].f = v; break; }
    case 'D': { gdouble v = CALL (gdouble); r->fpr[0].d = v; break; }
  }
}

/* The entry of the bridge, or NULL if the call is done and its result in the registers. */
gpointer enter (Method * m, Registers * r, Value * stack) {
  gpointer env = r->gpr[0].l;
  /* The constructor of Throwable or a method that it calls is hooked. */
  gboolean is_own_call = gum_tls_key_get_value (capturing) != NULL;

  g_atomic_int_add (&m->in_flight, 1);
  if (!is_own_call && !is_dropped (m, env, r->gpr[1].l)) {
    g_atomic_int_add (&m->in_flight, -1);
    g_atomic_int_add (&m->finished, 1);
    return m->js_entry;
  }
  if (!is_own_call)
    g_atomic_pointer_add (&m->filtered, 1);
  call_original (m, r, stack);
  g_atomic_int_add (&m->finished, 1);
  g_atomic_int_add (&m->in_flight, -1);
  return NULL;
}
`;

const MIN_SLOTS = 256;
const SLOT_SIZE = 16;
const TABLE_HEADER_SIZE = 8;
const ENTRY_SIZE = 256;
export const MAX_FILTERED_HOOKS = 32;

const [JS_ENTRY, METHOD, HOLDER, SHORTY, HOOKS, FILTERED_HOOKS, NEGATED, TABLE, RECEIVERS, FILTERED, IN_FLIGHT, FINISHED, IS_STATIC, METHOD_SIZE] = [
  0, 8, 16, 24, 32, 40, 48, 56, 64, 72, 80, 84, 88, 96,
];

// What a hook of the method records. Without both, it records every call, which JavaScript has to see then.
export type NativeCheck = { callerFilter: CallerFilter | null; receiverClass?: NativePointer };

type Compiled = {
  cm: CModule;
  symbols: unknown;
  addMethod: NativeFunction<void, [NativePointer, UInt64, UInt64]>;
  setTable: NativeFunction<void, [NativePointer, NativePointer]>;
};
let compiled: Compiled | undefined | null;

// Otherwise another thread could change the same table meanwhile.
const KEEP_LOCK: NativeFunctionOptions = { scheduling: "exclusive" };

const SHORTY_OF_TYPE: Record<string, string> = {
  void: "V",
  boolean: "Z",
  byte: "B",
  char: "C",
  short: "S",
  int: "I",
  long: "J",
  float: "F",
  double: "D",
};

// Undefined where the C code can't be used: then JavaScript checks each call.
function compile(): Compiled | undefined {
  if (compiled !== undefined) return compiled ?? undefined;
  compiled = null;
  if (Process.arch !== "arm64" && Process.arch !== "x64") return undefined;
  const ids = throwableIds();
  if (!ids) return undefined;
  try {
    const pointerTo = (value: NativePointer) => Memory.alloc(Process.pointerSize).writePointer(value);
    const symbols = {
      throwable_class: pointerTo(ids.classRef),
      throwable_init: pointerTo(ids.init),
      throwable_backtrace: pointerTo(ids.backtrace),
    };
    const cm = compileCModule(SOURCE, symbols);
    compiled = {
      cm,
      symbols,
      addMethod: new NativeFunction(cm.add_method, "void", ["pointer", "uint64", "uint64"], KEEP_LOCK),
      setTable: new NativeFunction(cm.set_table, "void", ["pointer", "pointer"], KEEP_LOCK),
    };
  } catch (e) {
    logger.debug(`The calls of Java hooks are filtered in JavaScript: ${e}`);
  }
  return compiled ?? undefined;
}

function writeEntry(code: NativePointer, pc: NativePointer, method: NativePointer, enter: NativePointer): void {
  if (Process.arch === "arm64") writeArm64Entry(new Arm64Writer(code, { pc }), method, enter);
  else writeX64Entry(new X86Writer(code, { pc }), method, enter);
}

function writeArm64Entry(writer: Arm64Writer, method: NativePointer, enter: NativePointer): void {
  const registers: [Arm64Register, Arm64Register][] = [
    ["d6", "d7"],
    ["d4", "d5"],
    ["d2", "d3"],
    ["d0", "d1"],
    ["x6", "x7"],
    ["x4", "x5"],
    ["x2", "x3"],
    ["x0", "x1"],
  ];
  const restore = () => {
    for (const [a, b] of [...registers].reverse()) writer.putPopRegReg(a, b);
    writer.putPopRegReg("x29", "x30");
  };
  writer.putPushRegReg("x29", "x30");
  writer.putMovRegReg("x29", "sp");
  for (const [a, b] of registers) writer.putPushRegReg(a, b);
  writer.putLdrRegAddress("x0", method);
  writer.putMovRegReg("x1", "sp");
  writer.putAddRegRegImm("x2", "x29", 16);
  writer.putLdrRegAddress("x16", enter);
  writer.putBlrReg("x16");
  writer.putCbzRegLabel("x0", "done");
  writer.putMovRegReg("x16", "x0");
  restore();
  writer.putBrReg("x16");
  writer.putLabel("done");
  restore();
  writer.putRet();
  writer.flush();
}

function writeX64Entry(writer: X86Writer, method: NativePointer, enter: NativePointer): void {
  const gprs: X86Register[] = ["rdi", "rsi", "rdx", "rcx", "r8", "r9"];
  const FPR_COUNT = 8;
  // movsd [rsp + offset], xmm<n> or movsd xmm<n>, [rsp + offset]. All at once, as putBytes() takes much longer than the other calls.
  const moveFprs = (opcode: number, count: number) =>
    writer.putBytes(Array.from({ length: count }, (_, n) => [0xf2, 0x0f, opcode, 0x44 | (n << 3), 0x24, (gprs.length + n) * 8]).flat());
  const [STORE, LOAD] = [0x11, 0x10];
  writer.putPushReg("rbp");
  writer.putMovRegReg("rbp", "rsp");
  writer.putSubRegImm("rsp", (gprs.length + FPR_COUNT) * 8);
  gprs.forEach((register, i) => writer.putMovRegOffsetPtrReg("rsp", i * 8, register));
  moveFprs(STORE, FPR_COUNT);
  writer.putMovRegAddress("rdi", method);
  writer.putMovRegReg("rsi", "rsp");
  writer.putLeaRegRegOffset("rdx", "rbp", 16);
  writer.putMovRegAddress("rax", enter);
  writer.putCallReg("rax");
  writer.putTestRegReg("rax", "rax");
  writer.putJccShortLabel("je", "done", "no-hint");
  writer.putMovRegReg("r11", "rax");
  gprs.forEach((register, i) => writer.putMovRegRegOffsetPtr(register, "rsp", i * 8));
  moveFprs(LOAD, FPR_COUNT);
  writer.putLeave();
  writer.putJmpReg("r11");
  writer.putLabel("done");
  writer.putMovRegRegOffsetPtr("rax", "rsp", 0);
  moveFprs(LOAD, 1);
  writer.putLeave();
  writer.putRet();
  writer.flush();
}

// The code of a hooked method and what it needs. Patching code takes about 1 ms however much it is, so a page is written at once.
// An entry is never used again, as a thread that is about to jump into it would then call another method.
type Entry = { code: NativePointer; data: NativePointer };
const unusedEntries: Entry[] = [];
const kept: NativePointer[] = [];
const shorties = new Map<string, NativePointer>();

function takeEntry({ cm }: Compiled): Entry {
  if (unusedEntries.length === 0) {
    const page = Memory.alloc(Process.pageSize);
    const count = Process.pageSize / ENTRY_SIZE;
    const data = Memory.alloc(count * METHOD_SIZE);
    for (let i = 0; i < count; i++) unusedEntries.push({ code: page.add(i * ENTRY_SIZE), data: data.add(i * METHOD_SIZE) });
    Memory.patchCode(page, Process.pageSize, (writable) => {
      unusedEntries.forEach(({ code, data }, i) => writeEntry(writable.add(i * ENTRY_SIZE), code, data, cm.enter));
    });
    kept.push(page, data);
  }
  return unusedEntries.pop()!;
}

// The methods that were on a stack before, with a bit for each filter that matches the name. Hooked methods with the same filters,
// e.g. all of a hook file, share one.
class MethodTable {
  private static readonly shared = new Map<string, MethodTable>();

  static of(module: Compiled, filters: readonly CallerFilter[]): MethodTable {
    const key = JSON.stringify(filters);
    let table = MethodTable.shared.get(key);
    if (!table) MethodTable.shared.set(key, (table = new MethodTable(module, key, filters.map(compileCallerFilter))));
    table.users++;
    return table;
  }

  // Points to the current memory of the table, which the C code reads in each call.
  readonly pointer = Memory.alloc(Process.pointerSize);
  private readonly kept: NativePointer[] = [];
  private users = 0;
  private slots = 0;
  private count = 0;
  private readonly stopNames: () => void;

  private constructor(
    private readonly module: Compiled,
    private readonly key: string,
    readonly matchers: readonly CallerMatcher[],
  ) {
    this.stopNames = onMethodNamesChanged((names, method) => (method === undefined ? this.reset(names) : this.add(method, names)));
  }

  release(): void {
    if (--this.users > 0) return;
    this.stopNames();
    MethodTable.shared.delete(this.key);
  }

  private get table(): NativePointer {
    return this.kept[this.kept.length - 1];
  }

  private reset(names: ReadonlyMap<number, string>): void {
    this.slots = MIN_SLOTS;
    while (this.slots < names.size * 4) this.slots *= 2;
    this.count = 0;
    // Memory.alloc() clears the memory. The old one stays, as a call can still read it.
    this.kept.push(Memory.alloc(TABLE_HEADER_SIZE + this.slots * SLOT_SIZE));
    this.table.writeU32(this.slots - 1);
    for (const [method, name] of names) this.insert(method, name);
    this.module.setTable(this.pointer, this.table);
  }

  private add(method: number, names: ReadonlyMap<number, string>): void {
    if ((this.count + 1) * 2 > this.slots) this.reset(names);
    else this.insert(method, names.get(method)!);
  }

  private insert(method: number, name: string): void {
    const hooks = this.matchers.reduce((bits, matcher, i) => (matcher.matchesName(name) ? bits + 2 ** i : bits), 0);
    this.module.addMethod(this.table, uint64(method), uint64(hooks));
    this.count++;
  }
}

export class JavaNativeFilter implements CallCounts {
  private readonly entry: Entry;
  private readonly holder: NativePointer;
  private readonly bridgeEntry: NativePointer;
  private readonly table?: MethodTable;
  // Of its own, as a call can still be in C when a removed hook releases its class.
  private readonly receivers: NativePointer[] = [];
  private readonly receiverTable?: NativePointer;

  // Undefined if the calls of this method can't be checked in C.
  static create(method: Java.Method, checks: readonly NativeCheck[]): JavaNativeFilter | undefined {
    if (checks.length > MAX_FILTERED_HOOKS || !checks.every(({ callerFilter, receiverClass }) => callerFilter || receiverClass)) return undefined;
    const module = compile();
    const bridgeEntry = module && nativeEntryOf(method);
    return bridgeEntry && new JavaNativeFilter(module, method, bridgeEntry, checks);
  }

  private constructor(
    module: Compiled,
    private readonly method: Java.Method,
    bridgeEntry: NativePointer,
    checks: readonly NativeCheck[],
  ) {
    this.entry = takeEntry(module);
    const { data } = this.entry;
    const types = [method.returnType, ...method.argumentTypes].map(({ className, name }) => SHORTY_OF_TYPE[className ?? name] ?? "L");
    this.bridgeEntry = bridgeEntry;
    const shorty = types.join("");
    if (!shorties.has(shorty)) shorties.set(shorty, Memory.allocUtf8String(shorty));
    this.holder = Java.vm.getEnv().newGlobalRef(method.holder.class.$h);
    const filters = checks.flatMap(({ callerFilter }) => callerFilter ?? []);
    if (filters.length > 0) this.table = MethodTable.of(module, filters);
    const matchers = this.table?.matchers ?? [];
    // In the order of the bits: a hook with a callerFilter has the one of its filter.
    const receivers = [...checks.filter(({ callerFilter }) => callerFilter), ...checks.filter(({ callerFilter }) => !callerFilter)];
    if (receivers.some(({ receiverClass }) => receiverClass)) {
      this.receiverTable = Memory.alloc(receivers.length * Process.pointerSize);
      for (const [i, { receiverClass }] of receivers.entries()) {
        if (!receiverClass) continue;
        const reference = Java.vm.getEnv().newGlobalRef(receiverClass);
        this.receivers.push(reference);
        this.receiverTable.add(i * Process.pointerSize).writePointer(reference);
      }
    }
    data.add(JS_ENTRY).writePointer(bridgeEntry);
    data.add(METHOD).writePointer(method.handle);
    data.add(HOLDER).writePointer(this.holder);
    data.add(SHORTY).writePointer(shorties.get(shorty)!);
    data.add(HOOKS).writeU64(uint64(2 ** checks.length - 1));
    data.add(FILTERED_HOOKS).writeU64(uint64(2 ** matchers.length - 1));
    data.add(NEGATED).writeU64(uint64(matchers.reduce((bits, { negated }, i) => (negated ? bits + 2 ** i : bits), 0)));
    data.add(TABLE).writePointer(this.table?.pointer ?? NULL);
    data.add(RECEIVERS).writePointer(this.receiverTable ?? NULL);
    data.add(IS_STATIC).writeU32(method.type === Java.MethodType.Static ? 1 : 0);
  }

  attach(): void {
    setNativeEntry(this.method, this.entry.code);
  }

  get filteredCalls(): number {
    return this.entry.data.add(FILTERED).readU64().toNumber();
  }

  get inFlight(): number {
    return this.entry.data.add(IN_FLIGHT).readS32();
  }

  get finished(): number {
    return this.entry.data.add(FINISHED).readS32();
  }

  // Calls that are in C now still use its memory: call release() once none is in flight.
  detach(): void {
    setNativeEntry(this.method, this.bridgeEntry);
  }

  release(): void {
    this.table?.release();
    Java.vm.perform(() => {
      for (const reference of [this.holder, ...this.receivers]) Java.vm.getEnv().deleteGlobalRef(reference);
    });
  }
}
