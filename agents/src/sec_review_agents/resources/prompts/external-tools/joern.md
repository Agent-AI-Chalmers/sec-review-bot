# Joern

- The sandbox provides `joern` and `joern-parse` for code property graph analysis.
- Use bash to invoke them, and inspect `joern --help` or `joern-parse --help` when you need to discover their interfaces.
- Create the CPG without `--language` first; Joern detects the language from the source files: `joern-parse {{workspace_root}} -o /tmp/cpg.bin`. `joern-parse` accepts one input path; pass the repository root, not several files. If detection is ambiguous, pass the language explicitly; `joern-parse --list-languages` reports the identifiers accepted by this installation (for example `C`, `JAVASRC`, `PHP`, `JAVASCRIPT`, `GOLANG`, and `PYTHONSRC`, case-insensitive).

## CPGQL evidence protocol

Use CPGQL evidence for graph claims. Grep is not evidence for call paths, dataflow, dominance, or reachability.

Prefer documented traversal steps. Avoid arbitrary Scala and undocumented helpers; `.map` and `.filter` are allowed for filtering and shaping results. The `@main def exec()` wrapper and `println(...)` shown under Execution notes are script plumbing, not arbitrary Scala:

- Find calls by name and the methods that contain them: `cpg.call.name("NAME").method.name.l` (may include same-name methods; verify `methodFullName`/package when it matters)
- Callees inside a function: `cpg.method.name("F").call.name.l`
- Parameters: `cpg.method.name("F").parameter.name.l`
- Reachability from a parameter to a sink: `cpg.call.name("SINK").argument.reachableBy(cpg.method.name("F").parameter.name("p")).size`
- Paths, when the frontend supports them: `...reachableByFlows(...).p`
- CFG nodes: `cpg.method.name("F").cfgNode.l` (attach `cfgNode` to a method, not directly to a `Call`).
- Dominance: `cpg.call.name("SINK").dominatedBy.code.l` lists the nodes that dominate the sink; `.dominates`, `.postDominates`, and `.postDominatedBy` are the other control-flow steps. Do not use `.dominator` or `.postDominator`; they are not Joern steps.

For a graph claim, record:

1. Its type: `EXISTENCE`, `REACHABILITY`, `COVERAGE`, or `BYPASS`. `BYPASS` is an attempt to find a path that avoids the validation; "none found" is a valid result.
2. A one-line query plan: source, sink, validation, expected result.
3. The CPGQL, its result summary, and your interpretation.

A bare call-name or literal lookup without caller/path context is not sufficient evidence. Do not claim `COVERAGE` from the presence of a check; show dominator or path evidence. If the CPG lacks the needed edge or language feature, name it and mark the claim unsupported.

## Execution notes

- Run Joern non-interactively from a writable directory: write a script shaped like the example below to `/tmp/query.sc` and invoke `cd /tmp && joern --script /tmp/query.sc`. Do not use `joern --script /dev/stdin`.
- In script mode, `.l`, `.size`, and similar expressions do not echo automatically; wrap the value in `println(...)`. For example:

  ```scala
  @main def exec() = {
    importCpg("/tmp/cpg.bin")
    println(cpg.call.name("SINK").method.name.l)
  }
  ```

- Empty output and a clean error are different outcomes; report which one occurred.
