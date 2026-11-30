# Joern

- The sandbox provides `joern` and `joern-parse` for code property graph analysis.
- Use bash to invoke them, and inspect `joern --help` or `joern-parse --help` when you need to discover their interfaces.
- Create the CPG without `--language` first; Joern detects the language from the source files: `joern-parse {{workspace_root}} -o /tmp/cpg.bin`. If detection is ambiguous, pass the language explicitly; `joern-parse --list-languages` reports the identifiers accepted by this installation (for example `C`, `JAVASRC`, `PHP`, `JAVASCRIPT`, `GOLANG`, and `PYTHONSRC`, case-insensitive).
- For a non-interactive query, pipe separate lines containing `importCpg("/tmp/cpg.bin")` and the query into `joern` from a writable directory such as `/tmp`.
- Do not use `joern --script /dev/stdin`; Joern treats scripts as files and that stdin form may not terminate.
