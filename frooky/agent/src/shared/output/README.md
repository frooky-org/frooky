# Output Format Types

The types in [`frookyOutput.ts`](./frookyOutput.ts) describe every record that frooky writes to `output.ndjson` (and to `output.json` with `--format json`):

- `SessionStartRecord` (`type: "session-start"`) and `HookFileRecord` (`type: "hook-file"`), written by the Python host ([`session_records.py`](../../../../runner/session_records.py))
- `HookRecord` (`type: "hook"`) and `CallRecord` (`type: "call"`), written by the agent ([`../event/`](../event/))
- `SessionEndRecord` (`type: "session-end"`), written by the Python host from the agent's `hookSummary()`

`--minimal` output is for compact human reading and is not part of these types.

## JSON Schema

`npm run build:jsonSchema` generates two output schemas from `OutputRecord`:

- `docs/schema/frooky-output-ndjson.schema.json`, for one record (`output.ndjson` line)
- `docs/schema/frooky-output-json.schema.json`, for an array of records (`--format json`)
