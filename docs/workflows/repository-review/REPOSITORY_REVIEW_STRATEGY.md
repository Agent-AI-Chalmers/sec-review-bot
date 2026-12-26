# Repository Review Strategy

Language: English | [中文](REPOSITORY_REVIEW_STRATEGY.zh.md)

## Scope

`repository-review` is a repository-level workflow independent of `issue-review` and `pull-request-review`. It screens the repository, condenses file-level suspicious points into a small number of high-value problem clusters called `case`s, sends worthwhile cases through `analyzer / cvss-v4-scoring / mitigator / verifier`, and publishes a repository summary plus a small number of draft PRs.

The workflow favors broad initial coverage, then denoising and consolidation, and ends with output a reviewer can inspect. No single agent is expected to understand the whole repository, and the workflow does not try to maximize raw finding count.

## Stage Model

The workflow is organized into these segments:

1. `scan / case formation`: `discovery -> triage`
2. `per-case review`: run `analyzer / cvss-v4-scoring / mitigator / verifier` for each retained `case`
3. `delivery`: `delivery-planning -> delivery-execution`, followed by GitHub App publishing summary and draft PRs

`cvss-v4-scoring` runs in parallel with the mitigation / verification path for the same case. Delivery execution calls the patch-synthesis submodule for `combined` deliveries.

## Stage Intent

### `discovery`

Discovery screens local chunks instead of giving an agent free-form repository exploration.

<!-- doc-default: AGENT_DISCOVERY_CHUNK_STRATEGY; source=agents/src/sec_review_agents/scan_stages/discovery/stage.py -->

Discovery defaults to `single-file`: each model call scans one complete file. Deployments can select `AGENT_DISCOVERY_CHUNK_STRATEGY=batched` to group nearby files within a context budget and share local context. See [Discovery design](DISCOVERY_AGENT_DESIGN.md) for file selection and budget rules.

Discovery emits structured `candidate`s with location, category, rationale, and confidence. It stops short of vulnerability confirmation and `vulnerability_type` / `CWE` classification, keeping this stage high-recall and lightweight.

Its job is initial coverage, not final confirmation, cross-file root-cause merging, or report generation.

### `triage`

`triage` sits after `discovery` and before `analyzer`. It denoises high-recall file-level candidates and condenses them into a small number of high-value cases.

<!-- doc-default: AGENT_TRIAGE_MODE; source=agents/src/sec_review_agents/scan_stages/triage/stage.py -->

Triage defaults to `batched`: batch drafts process candidate groups, then one global refinement reconciles the full candidate set. Deployments can set `AGENT_TRIAGE_MODE=single` to use one draft and one global refinement instead.

Triage uses observable repository evidence to retain, suppress, or merge candidates. A merge means the candidates describe the same observable security issue, not merely a similar pattern.

It should not over-merge just because candidates share a file, route, or vulnerability class. It should also avoid early suppression just because behavior is documented, marked internal/debug/legacy, or protected by an incomplete guard. Only cases worth further analysis enter analyzer.

For case volume, validation costs, and independent review, see [Recall, validation, and review cost](CASE_VOLUME_AND_VALIDATION.md).

### `analyzer`

Ordinary cases enter `analyzer` after `triage` retains them. Incremental reviews also create deletion cases that enter analysis directly; see [incremental review strategy](REPOSITORY_INCREMENTAL_REVIEW_STRATEGY.md). This stage reuses the narrative-first approach and outputs narratives ordered by `priority`, locations, source facts, sink facts, proof gaps, vulnerability type / CWE classification, and reviewer-facing summary.

Analyzer checks candidate clues and produces evidence-backed conclusions before mitigation and delivery. Its verdict does not gate mitigation or verification; later stages may leave code unchanged when no justified repair exists.

`analyzer` must respect case scope boundaries:

- it may confirm, narrow, or reject the current case;
- but it must not rewrite the current case into another independent issue while continuing under the same `case_id`;
- nearby independent issues must not enter the current case's `narratives`, mitigation, verification, or delivery execution.

### `cvss-v4-scoring`

`cvss-v4-scoring` runs after `analyzer`. It decides CVSS v4 Base metrics from analyzer facts and outputs standardized `vector / base_score / severity`. The score is report-layer risk expression, not the main scheduling or repair-priority signal.

The stage performs targeted fact checks and standardized scoring within the current case. It does not revisit analyzer's vulnerability judgment or use post-fix state.

### `mitigator`

`mitigator` uses the analysis and repository evidence to decide whether a repair is justified. When it changes code, it should keep the patch close to the actual boundary or dangerous operation, with minimal, reviewable scope. Broad discovery, unrelated reanalysis, and large refactors are outside this stage.

### `verifier`

`verifier` independently reviews analyzer and mitigator output. It checks whether analyzer overstated the claim, whether the patch fixes the target, and whether the patch introduces obvious side effects or bypasses.

In repository review, `verifier` checks both the report and the patch and provides the final quality gate for delivery eligibility decisions.

Verifier restores an independent workspace from the input snapshot and applies the mitigation patch before starting its investigation. The workspace contains the patched code and is writable for verification commands and tests. If the patch cannot be applied, verification fails rather than judging patch coverage from unpatched baseline code.

### `delivery-planning`

Only case results with `deliverable=true` enter delivery planning and execution.

`delivery-planning` groups verified cases into delivery units. Its main facts come from prepared per-case outputs, not the final shared workspace state. It prefers case item payload, mitigation overview, changed files, and workbench state; it reads per-case patches only when those inputs cannot explain a delivery coupling question.

Merge decisions are based on whether delivery must be bound to the same PR, not whether cases are semantically related. Create a `combined` delivery only when coordinated execution, shared patch scope, release dependency, or split-publish execution conflict requires it; otherwise keep `single`. Delivery execution consumes that plan and produces the public delivery result. The app consumes the result and does not infer merge strategy backward.

### `delivery-execution`

Delivery execution takes the plan from `delivery-planning` and produces the outputs the GitHub app can publish. A `single` delivery packages the file changes already produced for one case. A `combined` delivery asks the patch-synthesis submodule to produce one coordinated final file state.

Execution order is fixed:

1. determine delivery execution units from delivery-planning constraints;
2. call the patch-synthesis submodule for `combined` deliveries;
3. assemble delivery result and write only actually publishable delivery outputs.

Delivery execution has two paths by delivery strategy:

- `single`: does not call an agent, does not enter the patch synthesis concurrency pool, and does not re-apply or copy case `workspace.patch`. It directly consumes the corresponding case's `review_record.mitigation.file_changes` and projects them into a publishable delivery output. If there are no publishable `file_changes`, that delivery is not written into public `deliveries[]`.
- `combined`: calls the patch-synthesis agent in an isolated clean workspace, consumes that delivery's case summaries, verifier results, and reference patches, and directly generates the final file state for that delivery. Concurrency is controlled by `REPOSITORY_PATCH_SYNTHESIS_MAX_CONCURRENCY`, default `4`.
