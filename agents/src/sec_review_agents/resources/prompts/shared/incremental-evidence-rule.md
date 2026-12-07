# Incremental Evidence Rule

- This run is scoped to a commit range, and `{{workspace_root}}` holds both ends of it: the current tree plus the history needed to read the change.
- Read what changed with git in `{{workspace_root}}`, such as `git diff <base>...<head> -- <path>`. Read only what a question needs; a large change does not have to be read end to end.
- Take the range boundaries from the window named in the review input rather than inferring them from the current tree, which shows only the result.
- Use `git log <base>..<head>` when commit attribution, ordering, or intent matters.
- Confirm or reject a vulnerability only with code-level evidence from `{{workspace_root}}`; commit messages are supporting context.
