import { setTimeoutOnJsThread } from "../jsThread";
import { logger } from "../logger";
import { CURRENT_PLATFORM } from "../platform";
import { unwoundCalls } from "../hook/unwoundCalls";
import { cppExceptionOnStack } from "../native/cppException";
import { compileCModule } from "./cModule";

// Numbered workarounds for what only the Interceptor of frida-gum can really solve, as the basis of pull requests.
// Remove each section once upstream has it. Keep each `Issue N` block self-contained (upstream file/function, cause or
// need, and `Upstream PR` where applicable).
// General bugs, which a plain Frida script has too. Everybody profits from their pull requests, so these come first, in this order:
//   - Issue 1: Abort on Android when the app throws a C++ exception through a hooked function
//   - Issue 2: Crash of a function prepared with gum-graft that is hooked again right after its last hook was removed

// Issue 1 (frida-gum `gum/backend-linux/gumunwindbroker-linux.c`: `_gum_unwind_broker_backend_activate()`):
//   Symptom: on Android, the app ends with `abort()` when it throws a C++ exception through a hooked function, also if it
//     catches it further up. The hook needs no `onLeave`.
//   Root cause: a hooked function returns to a trampoline of Gum, for which an unwinder has no information. Gum translates such
//     an address in `_Unwind_Find_FDE()` and `__gxx_personality_v0()`, but only in its own copy of them. On Android, each
//     library of the app has a copy too, in itself or in libc++_shared.so. On x86_64, the same happens to a call in the first
//     instructions of a function, which Gum moves.
//   Workaround: `letExceptionsPassHooks()` hooks `dl_iterate_phdr()`, which every copy calls for each return address on the
//     stack, to get the module that has it. If none has it and it is one that the Interceptor put there, the unwinder gets a
//     module made by frooky. Its unwind information has one rule: the caller is at the address that belongs there. frooky also
//     learns that way which hooked functions an exception leaves (`unwoundCalls`).
//   Upstream PR: do the same in the unwind broker on Android, with the call stack that Gum has already.
const UNWINDING_SOURCE = /* c */ `
#include <glib.h>
#include <gum/guminterceptor.h>
#include <string.h>

typedef struct { gsize addr; const char * name; const void * phdrs; guint16 phnum; } ModuleInfo;
typedef struct { guint32 type, flags; gsize offset, vaddr, paddr, filesz, memsz, align; } Phdr;
typedef int (* ModuleCallback) (ModuleInfo * info, gsize size, void * data);
typedef gpointer (* Nested) (void);
typedef struct { ModuleCallback callback; void * data; } Call;

#define PT_LOAD 1
#define PT_GNU_EH_FRAME 0x6474e550

extern void frooky_calibrate (gpointer outer, gpointer inner, gpointer return_address);
extern gsize frooky_find (gpointer ic, gpointer data, gpointer * header, gpointer * start);

extern gpointer own_return_address (void);
static gpointer outer_ic, inner_ic;
gpointer outer (void) { return own_return_address (); }
void on_outer (GumInvocationContext * ic) { outer_ic = ic; }
void on_inner (GumInvocationContext * ic) { inner_ic = ic; }
void on_nothing (GumInvocationContext * ic) {}
/* Called by its address, as the compiler would inline it. */
gboolean calibrate (Nested call_outer) {
  gpointer return_address = call_outer ();
  if (outer_ic == NULL || inner_ic == NULL) return FALSE;
  frooky_calibrate (outer_ic, inner_ic, return_address);
  return TRUE;
}

void on_enter (GumInvocationContext * ic) {
  Call * call = GUM_IC_GET_INVOCATION_DATA (ic, Call);
  call->callback = (ModuleCallback) gum_invocation_context_get_nth_argument (ic, 0);
  call->data = gum_invocation_context_get_nth_argument (ic, 1);
}

void on_leave (GumInvocationContext * ic) {
  Call * call = GUM_IC_GET_INVOCATION_DATA (ic, Call);
  gpointer header, start;
  gsize base;
  Phdr phdrs[2];
  ModuleInfo info;
  if (gum_invocation_context_get_return_value (ic) != NULL || call->data == NULL) return;
  base = frooky_find (ic, call->data, &header, &start);
  if (base == 0) return;
  memset (phdrs, 0, sizeof (phdrs));
  phdrs[0].type = PT_LOAD;
  phdrs[0].vaddr = (gsize) start - base;
  phdrs[0].filesz = phdrs[0].memsz = RANGE;
  phdrs[1].type = PT_GNU_EH_FRAME;
  phdrs[1].vaddr = (gsize) header - base;
  phdrs[1].filesz = phdrs[1].memsz = HEADER_SIZE;
  info.addr = base;
  info.name = "";
  info.phdrs = phdrs;
  info.phnum = 2;
  gum_invocation_context_replace_return_value (ic, (gpointer) (gsize) call->callback (&info, sizeof (info), call->data));
}
`;

// An unwinder looks for the address before the one that a call returns to.
const RANGE = 32;
const HEADER_SIZE = 12;

// GumInvocationStackEntry: the function's GumFunctionContext, the return address, the stack pointer, the ID of the stack, and
// then the GumInvocationContext. An array per thread has one for each hooked function that is running.
const CONTEXT_OFFSET = 4 * 8;
const RETURN_ADDRESS_OFFSET = 8;
const SP_OFFSET = 2 * 8;

// Where a GumFunctionContext has its fields: `onLeave` is what a hooked function returns to, and `onInvoke` runs the first
// instructions of the function, which the hook has overwritten.
type Layout = { entrySize: number; onLeave: number; onInvoke: number; prologue: number; prologueLength: number; functionAddress: number };

// `sp` is the one when the function was called, for a hooked function that is running.
type Caller = { address: NativePointer; returnAddress: NativePointer; sp?: NativePointer };
type Description = { base: number; header: NativePointer };

const isArm64 = Process.arch === "arm64";
const MAX_CONTEXT_FIELDS = 40;
const MAX_INVOKE_BYTES = 256;
const MAX_UNWINDER_BYTES = 16 * 1024;
const RETRY_MS = 5;
const MAX_RETRIES = 1000;

let layout: Layout | undefined;
let isInstalled = false;
// The code of a function that returns its return address.
let ownReturnAddress: NativePointer | undefined;
// Kept for good, as the C++ runtime of the app keeps addresses of the descriptions.
const descriptions = new Map<string, Description>();
const kept: unknown[] = [];

// Call it before the app runs the hooked functions: a new hook is only active once this thread has left JavaScript.
export function letExceptionsPassHooks(): void {
  if (isInstalled || CURRENT_PLATFORM !== "android") return;
  isInstalled = true;
  try {
    const module = compile();
    const iterateModules = Process.getModuleByName("linker64").getExportByName("__loader_dl_iterate_phdr");
    Interceptor.attach(iterateModules, { onEnter: module.on_enter, onLeave: module.on_leave });
    calibrate(module);
  } catch (e) {
    warnAboutExceptions(e);
  }
}

const warnAboutExceptions = (reason: unknown): void => logger.warn(`The app ends if it throws a C++ exception through a hooked function: ${reason}`);

function compile(): CModule {
  ownReturnAddress = Memory.alloc(Process.pageSize);
  Memory.patchCode(ownReturnAddress, 32, (code) => {
    const nop = isArm64 ? [0x1f, 0x20, 0x03, 0xd5] : [0x90, 0x90, 0x90, 0x90];
    // mov x0, x30; ret or mov rax, [rsp]; ret
    const body = isArm64 ? [0xe0, 0x03, 0x1e, 0xaa, 0xc0, 0x03, 0x5f, 0xd6] : [0x48, 0x8b, 0x04, 0x24, 0xc3];
    code.writeByteArray([...Array(5).fill(nop).flat(), ...body]);
  });
  const symbols = {
    own_return_address: ownReturnAddress,
    frooky_calibrate: new NativeCallback(readLayout, "void", ["pointer", "pointer", "pointer"]),
    frooky_find: new NativeCallback(find, "size_t", ["pointer", "pointer", "pointer", "pointer"]),
  };
  const module = compileCModule(`#define RANGE ${RANGE}\n#define HEADER_SIZE ${HEADER_SIZE}\n${UNWINDING_SOURCE}`, symbols);
  kept.push(module, symbols);
  return module;
}

// Two nested calls of hooked functions show where Gum keeps what find() needs, as it has no function for it.
function calibrate(module: CModule): void {
  const listeners = [
    Interceptor.attach(module.outer, { onEnter: module.on_outer, onLeave: module.on_nothing }),
    Interceptor.attach(ownReturnAddress!, { onEnter: module.on_inner, onLeave: module.on_nothing }),
  ];
  const callOuter = new NativeFunction(module.calibrate, "bool", ["pointer"]);
  const attempt = (attemptsLeft: number): void => {
    Interceptor.flush();
    const isHooked = callOuter(module.outer);
    if (!isHooked && attemptsLeft > 0) {
      setTimeoutOnJsThread(() => attempt(attemptsLeft - 1), RETRY_MS);
      return;
    }
    listeners.forEach((listener) => listener.detach());
    if (!layout) warnAboutExceptions(isHooked ? "this version of Frida keeps its calls in another way" : "the hooks don't get active");
  };
  attempt(MAX_RETRIES);
}

function readLayout(outer: NativePointer, inner: NativePointer, returnAddress: NativePointer): void {
  const context = inner.sub(CONTEXT_OFFSET).readPointer();
  // The memory can end behind the context.
  const fields = Array.from({ length: MAX_CONTEXT_FIELDS }, (_, i) => tryRead(context.add(i * 8)));
  const onLeave = fields.findIndex((field) => field?.equals(returnAddress)) * 8;
  const functionAddress = fields.findIndex((field) => field?.equals(ownReturnAddress!)) * 8;
  const entrySize = Number(inner.sub(outer));
  if (onLeave < 0 || functionAddress < 0 || entrySize <= CONTEXT_OFFSET || entrySize > Process.pageSize) return;
  layout = { entrySize, onLeave, onInvoke: onLeave - 8, prologueLength: onLeave - 3 * 8, prologue: onLeave - 4 * 8, functionAddress };
}

function find(context: NativePointer, data: NativePointer, header: NativePointer, start: NativePointer): number {
  try {
    const caller = layout && findCaller(context.sub(CONTEXT_OFFSET), wantedAddresses(data), layout);
    if (!caller) return 0;
    const { sp } = caller;
    if (sp) unwoundCalls.onUnwind(sp, () => cppExceptionOnStack(context.sub(CONTEXT_OFFSET).add(SP_OFFSET).readPointer(), sp));
    const description = describe(caller);
    header.writePointer(description.header);
    start.writePointer(caller.address.sub(RANGE / 2));
    return description.base;
  } catch (e) {
    logger.debug(`No unwind information for a C++ exception: ${e}`);
    return 0;
  }
}

// The data of the unwinder isn't public. libunwind and libgcc have the address among its first words.
const wantedAddresses = (data: NativePointer): NativePointer[] =>
  [0, 1, 2, 3].map((i) =>
    data
      .add(i * 8)
      .readPointer()
      .add(1),
  );

function findCaller(own: NativePointer, wanted: NativePointer[], { entrySize, onLeave }: Layout): Caller | undefined {
  const sp = own.add(SP_OFFSET).readPointer();
  let lowest = sp;
  let innermost: Required<Caller> | undefined;
  const contexts: NativePointer[] = [];
  // From the innermost call on. Below the first entry of the array is other memory.
  for (let entry = own.sub(entrySize); ; entry = entry.sub(entrySize)) {
    const entrySp = tryRead(entry.add(SP_OFFSET));
    if (!entrySp || entrySp.compare(lowest) < 0) break;
    lowest = entrySp;
    const functionContext = tryRead(entry);
    const address = functionContext && tryRead(functionContext.add(onLeave));
    if (!address) break;
    contexts.push(functionContext);
    if (innermost ? innermost.address.equals(address) : wanted.some((other) => other.equals(address))) {
      const caller = { address, returnAddress: entry.add(RETURN_ADDRESS_OFFSET).readPointer(), sp: entrySp };
      innermost ??= caller;
      // Only a recursive function has more than one call that returns to the same address.
      if (isUnwinderAt(sp, innermost.sp, caller)) return caller;
    }
  }
  if (innermost) return innermost;
  // Last, as the code of the hooked functions is next to each other.
  for (const context of contexts) {
    for (const address of wanted) {
      const caller = callInPrologue(context, address);
      if (caller) return caller;
    }
  }
  return undefined;
}

function tryRead(address: NativePointer): NativePointer | undefined {
  try {
    return address.readPointer();
  } catch {
    return undefined;
  }
}

// The unwinder keeps the registers of the call that it is at, on the stack: on arm64 sp and then pc, and on x86_64 rsp and 9
// words later rip.
function isUnwinderAt(from: NativePointer, to: NativePointer, { address, sp }: { address: NativePointer; sp: NativePointer }): boolean {
  const words = new BigUint64Array(from.readByteArray(Math.min(Number(to.sub(from)) & ~7, MAX_UNWINDER_BYTES))!);
  const [returnedSp, pc, distance] = [BigInt(String(isArm64 ? sp : sp.add(8))), BigInt(String(address)), isArm64 ? 1 : 9];
  for (let i = 0; i + distance < words.length; i++) if (words[i] === returnedSp && words[i + distance] === pc) return true;
  return false;
}

// Undefined for data, e.g. what the code of a hook has at its end.
function tryParse(address: NativePointer): Instruction | undefined {
  try {
    return Instruction.parse(address);
  } catch {
    return undefined;
  }
}

const isCall = ({ mnemonic }: Instruction): boolean => ["call", "bl", "blr"].includes(mnemonic);

// A call among the overwritten instructions returns to the copy of them. It belongs after the same call of the function.
function callInPrologue(context: NativePointer, address: NativePointer): Caller | undefined {
  const { onInvoke, prologue, prologueLength, functionAddress } = layout!;
  const copy = context.add(onInvoke).readPointer();
  if (address.compare(copy) <= 0 || address.compare(copy.add(MAX_INVOKE_BYTES)) > 0) return undefined;
  let calls = 0;
  let at = copy;
  while (at.compare(address) < 0) {
    const instruction = tryParse(at);
    if (!instruction) return undefined;
    if (isCall(instruction)) calls++;
    at = instruction.next;
  }
  if (!at.equals(address)) return undefined;
  const original = context.add(prologue).readPointer();
  const end = original.add(context.add(prologueLength).readU32());
  for (let next = original; next.compare(end) < 0;) {
    const instruction = Instruction.parse(next);
    next = instruction.next;
    if (isCall(instruction) && --calls === 0) {
      return { address, returnAddress: context.add(functionAddress).readPointer().add(next.sub(original)) };
    }
  }
  return undefined;
}

const DW_CFA_def_cfa = 0x0c;
const DW_CFA_val_expression = 0x16;
const DW_OP_const8u = 0x0e;
const DW_EH_PE_omit = 0xff;

// .eh_frame_hdr and .eh_frame of one function: sp is that of the caller already, and its pc is `returnAddress`.
// https://refspecs.linuxfoundation.org/LSB_5.0.0/LSB-Core-generic/LSB-Core-generic/ehframechpt.html
function describe({ address, returnAddress }: Caller): Description {
  const key = `${address} ${returnAddress}`;
  let description = descriptions.get(key);
  if (description) return description;
  const [pcRegister, spRegister] = isArm64 ? [30, 31] : [16, 7];
  // The length at its start isn't part of a record.
  const record = (bytes: number[]) => {
    const padded = [...bytes, ...Array((12 - (bytes.length % 8)) % 8).fill(0)];
    return [...bytesOf(padded.length, 4), ...padded];
  };
  const common = record([...bytesOf(0, 4), 1, 0, 1, 0x78, pcRegister, DW_CFA_def_cfa, spRegister, 0]);
  const start = address.sub(RANGE / 2);
  const rule = [DW_CFA_val_expression, pcRegister, 9, DW_OP_const8u, ...bytesOf(returnAddress, 8)];
  const frame = [...common, ...record([...bytesOf(common.length + 4, 4), ...bytesOf(start, 8), ...bytesOf(RANGE, 8), ...rule]), ...bytesOf(0, 4)];
  const header = Memory.alloc(16 + frame.length);
  header.add(16).writeByteArray(frame);
  header.writeByteArray([1, 0, DW_EH_PE_omit, DW_EH_PE_omit, ...bytesOf(header.add(16), 8)]);
  // Another base for each one, as libunwind finds them again by it.
  description = { base: descriptions.size + 1, header };
  descriptions.set(key, description);
  return description;
}

function bytesOf(value: NativePointer | number, size: number): number[] {
  const memory = Memory.alloc(8).writePointer(ptr(String(value)));
  return Array.from(new Uint8Array(memory.readByteArray(size)!));
}

// Issue 2 (frida-gum `gum/backend-arm64/guminterceptor-arm64.c`: `_gum_interceptor_backend_destroy_trampoline()`):
//   Symptom: where code signing is required, the app crashes with an access violation at 0x30 or 0xc8 when it calls a
//     function prepared with gum-graft that is hooked again right after its last listener was detached.
//   Root cause: both hooks share one `GumGraftedHook` in the binary. While a call is in flight, Gum delays destroying the old
//     `GumFunctionContext`, and then sets `user_data` to 0 although it already points to the new context.
//   Workaround: `FunctionListeners` never detaches the last listener of a function, and uses it again for its next hook.
//   Upstream PR: clear `user_data` only if it still points to the destroyed context (imports: `gum_import_target_clear_user_data()`).
export const KEEP_LAST_LISTENER = Process.codeSigningPolicy === "required";
