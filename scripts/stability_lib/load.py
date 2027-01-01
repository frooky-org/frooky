"""Check that the app survives, no event is lost and no memory is kept while hooks are installed, called and removed as fast as possible (docs/develop.md)."""

from __future__ import annotations

import time
from collections.abc import Callable, Iterator
from typing import Any

from benchmark_lib._benchmark import App, benchmark_parser, measure, restart, run_as_worker, run_cases, with_timeout

from stability_lib._memory import growing_memory

# More than the load and both waits for missing events, so that lost events don't count as a hang.
CASE_TIMEOUT = 40
LOAD_MS = 9000
THREADS = 4
MAX_WAIT_MS = 2000
# A case runs several times, as the first runs also fill caches.
ROUNDS = 6
WARM_UP_ROUNDS = 2
MAX_BYTES_PER_CALL = 10
MAX_BYTES_PER_RELOAD = 2000
# The app loads libraries meanwhile, whose hooks frooky keeps.
MAX_BYTES_PER_LIBRARY = 50_000
# About 1 MB of it is what frooky knows about the last 4,096 threads.
MAX_GROWTH_BYTES = 2_000_000
UNLOADS = 5
UNLOAD_AFTER_SECONDS = 0.3
# Frida goes on to free a script after unload(). A thread that Android suspends meanwhile, e.g. as another script is loaded, can crash in it.
FREED_AFTER_SECONDS = 0.3
RELOADED = ", hooks reloaded"
UNLOADED = ", frooky stops"
COUNTS = ("calls", "recorded", "dropped", "reloads", "meanwhile", "callsAfterwards", "recordedAfterwards")


def load_cases(app: App, duration_ms: int) -> Iterator[tuple[str, Callable[[], dict[str, Any]]]]:
    for index, name in enumerate(app.exports.stress_case_names()):
        yield name, lambda index=index: load_repeatedly(app, index, duration_ms)
        if name.endswith(RELOADED):
            yield name.replace(RELOADED, UNLOADED), lambda index=index: with_timeout(lambda: unload_under_load(app, index), CASE_TIMEOUT)


def load_repeatedly(app: App, index: int, duration_ms: int) -> dict[str, Any]:
    round_ms = duration_ms // ROUNDS
    options = {"threads": THREADS, "durationMs": round_ms}
    rounds = [with_timeout(lambda: app.exports.stress(index, options) | {"memory": app.exports.memory()}, CASE_TIMEOUT + round_ms / 1000) for _ in range(ROUNDS)]
    sums = {key: sum(each[key] for each in rounds) for key in COUNTS if key in rounds[0]}
    return {**rounds[0], **sums, "longestWaitNs": max(each["longestWaitNs"] for each in rounds), "rounds": rounds}


def unload_under_load(app: App, index: int) -> dict[str, Any]:
    """Stop frooky like Ctrl+C does, while the threads of another script call the hooked function."""
    app.exports.start_calls(index, THREADS)
    events_per_script = []
    for _ in range(UNLOADS):
        script = app.load_script()
        events: list[int] = []
        script.on("message", lambda message, _, events=events: events.append(payload.count("\n")) if isinstance(payload := message.get("payload"), str) else None)
        script.exports_sync.hook_for_unload(index)
        time.sleep(UNLOAD_AFTER_SECONDS)
        script.exports_sync.prepare_detach()
        script.unload()
        events_per_script.append(sum(events))
        time.sleep(FREED_AFTER_SECONDS)
    return {**app.exports.stop_calls(index), "unloadedEvents": events_per_script}


def run_worker(job: dict[str, Any]) -> dict[str, Any]:
    app = App(job)
    results = run_cases(app, load_cases(app, job["duration_ms"]), describe, restart=lambda: restart(app))
    app.stop()
    return {"device": job["title"], "results": results}


def memory_failure(rounds: list[dict[str, Any]]) -> str | None:
    counted, unit, max_bytes = next(each for each in (("reloads", "reload", MAX_BYTES_PER_RELOAD), ("meanwhile", "library", MAX_BYTES_PER_LIBRARY), ("calls", "call", MAX_BYTES_PER_CALL)) if each[0] in rounds[0])
    count = sum(each[counted] for each in rounds[WARM_UP_ROUNDS:])
    return growing_memory(rounds[WARM_UP_ROUNDS - 1]["memory"], rounds[-1]["memory"], count, unit, max_bytes, MAX_GROWTH_BYTES)


def failure_of(result: dict[str, Any]) -> str | None:
    if error := result.get("error"):
        return error
    if (wait_ms := result["longestWaitNs"] / 1e6) > MAX_WAIT_MS:
        return f"a thread waited {wait_ms:.0f} ms for one call"
    if "unloadedEvents" in result:
        has_events = all(result["unloadedEvents"]) or not result["eventsPerCall"]
        return None if result["calls"] and has_events else f"{result['calls']} calls, events before each stop: {result['unloadedEvents']}"
    if result.get("meanwhile") == 0:
        return "no library was loaded"
    expected = result["calls"] * result["eventsPerCall"]
    recorded, dropped = result["recorded"], result["dropped"]
    if not result["calls"]:
        return "the hooked function was never called"
    if recorded > expected:
        return f"{recorded} events of {expected} expected ones"
    if "reloads" in result:
        if not result["reloads"] or (expected and not recorded):
            return f"{result['reloads']} reloads and {recorded} events"
    elif recorded + dropped < expected:
        return f"{expected - recorded - dropped} of {expected} events are lost"
    if result["recordedAfterwards"] != result["callsAfterwards"] * result["eventsPerCall"]:
        return f"{result['recordedAfterwards']} events of {result['callsAfterwards']} calls after the load"
    return memory_failure(result["rounds"])


def describe(result: dict[str, Any]) -> str:
    if failure := failure_of(result):
        return f"FAILED {result['name']}: {failure}"
    wait = f"longest wait {result['longestWaitNs'] / 1e6:.0f} ms"
    if "unloadedEvents" in result:
        return f"passed {result['name']}: {result['calls']} calls, events before each stop: {result['unloadedEvents']}, {wait}"
    meanwhile = f", {result['reloads']} reloads" if "reloads" in result else ""
    meanwhile += f", {result['meanwhile']} libraries loaded" if "meanwhile" in result else ""
    heaps = [f"{heap} {' '.join(f'{each["memory"][heap] / 1e6:.1f}' for each in result['rounds'])}" for heap in result["rounds"][0]["memory"]]
    return f"passed {result['name']}: {result['calls']} calls, {result['recorded']} recorded, {result['dropped']} dropped{meanwhile}, {wait}, memory after each round in MB: {', '.join(heaps)}"


def main() -> int:
    if run_as_worker(run_worker):
        return 0
    parser = benchmark_parser(__doc__, case_example="'hooks reloaded'")
    parser.add_argument("--duration-ms", type=int, default=LOAD_MS, help=f"Milliseconds per case (default: {LOAD_MS})")
    parser.add_argument("--runtime", choices=("qjs", "v8"), default="qjs", help="JavaScript runtime (default: qjs, as frooky's)")
    parser.add_argument("--without-cmodule", action="store_true", help="Hook as on an iPhone without a jailbreak: swizzled Objective-C methods")
    args = parser.parse_args()
    reports, complete = measure("load", args, script="stability.py", duration_ms=args.duration_ms, runtime=args.runtime, without_cmodule=args.without_cmodule)
    failures = [f"{report['device']}: {result['name']}: {failure}" for report in reports for result in report["results"] if (failure := failure_of(result))]
    print(f"\n{len(failures)} of {sum(len(report['results']) for report in reports)} cases failed" + "".join(f"\n- {failure}" for failure in failures))
    return 0 if complete and not failures else 1
