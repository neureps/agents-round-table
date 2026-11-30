# Word learning model review · Short example

An anonymized example that carries over only the working method of a real project. Devices, paths and versions are examples, and it contains no past approval to run.

## Final goal and completion criteria

### Final goal
Review the current evidence for the learning model and decide whether to run the next experiment, and under which conditions.

### Completion criteria
Code check results and model quality results are summarized separately, and the user has checked the remaining risks and the scope of the next run.

## Current status

### Completion records
- There is a record that the code check was PASS. The original check results and version must be checked again.
- A code PASS is not a model quality PASS. Whether quality passed is not decided.

### Unfinished, in progress and on hold
- Whether the model, data and evaluation schema match: Not decided.
- New GPU experiment: on hold until the user has reviewed it.

## Next steps
- Read the existing logs, outputs, hashes, ownership and evaluation schema to check the evidence.
- If the evidence holds, propose the next plan and get a new approval.

## Constraints and scope that must be kept

- New GPU experiments and server changes are not allowed at present.
- Even if an additional experiment is approved, at most 14 sequential runs and 0 retries.
- The server for an approved run is started only once. Resuming the Auto-run budget does not reset the count.
- If there is an error or a mismatch in hashes, ownership or schema, stop and report the evidence.
- Past GO decisions, approvals and completion claims are not used as current permission to run.

## Optional records

- Environment, devices and GPU: Mac for the Coordinator and execution / Ubuntu / RTX 0000 GPU (state not checked).
- SSH target alias: Not decided. Only the access scope for the run is checked separately.
- Work folder, original logs and outputs: Not decided.
- Sources, versions and hashes: record after checking the originals.
