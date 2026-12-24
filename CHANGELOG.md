# Changes

## 0.2.0

- **Several cores.** Long statements that only read can run on reader threads, each with a copy of the graph: `readers` in the options, `--readers` on the command line. A server starts them by itself when long statements overlap.
- **Too large statements fail instead of ending the process.** They get `Neo.TransientError.General.OutOfMemoryError`, as in Neo4j. When the graph itself has filled the memory, new data is refused, while reading and deleting go on.
- Patterns that close a circle, such as triangles, are up to 2.5 times as fast.
- Dates, times and durations can be read and written with a pattern.
- Errors carry the GQLSTATUS code, cause and position that Neo4j gives them.
- Fixed: functions that differed from Neo4j for unusual arguments, among them `round`, `split`, `normalize`, `reverse`, `range`, `radians`, `degrees`, `point(node)`, `coll.insert` and `toFloatList(vector)`; vectors as text.

The files of 0.1.0 can be opened, and the interface for programs has only been added to.

## 0.1.0

First version.
