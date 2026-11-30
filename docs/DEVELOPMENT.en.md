# Development rules

The source of record for the current structure, ports, DTOs/APIs and state ownership is [Architecture](ARCHITECTURE.en.md). For where to add features and how to update documents, follow [§13](ARCHITECTURE.en.md#13-adding-features-and-updating-documents); for the user flow, the [README](../README.md); for the runtime environment and data locations, [RUNNING](RUNNING.en.md). Do not duplicate structural descriptions in this document.

## Changes and verification

1. Define the inputs and outputs, owned state, permissions, side effects, failure and retry boundaries of the behavior you are changing. Do not mix role or usage policy into a provider's static connection facts.
2. Start by editing the module that owns the behavior. Instead of passing the whole shared Engine or DOM to a service, declare the port it needs and wire it at the composition point. Record whether the existing facade and API stay compatible.
3. Verify state transitions with pure functions, and check transaction, file, API and DOM boundaries through actual behavior. Prefer tests that reproduce the defect over checks that merely restate source locations or strings. Keep the checks that detect defects such as missing imports.
4. Test with temporary databases, folders and fake providers. Do not create or delete real projects, registrations or original provider conversations as verification fixtures. Tests do not call real models, SSH or GPUs; run such experiments only deliberately and separately.
5. Run the necessary local verification and record the commands, results, runtime and what remains unverified. If there is no new change or failure, do not repeat checks that already passed without need.

```sh
node --test test/<related-behavior>.test.js
npm test
npm run check
git diff --check
# Delayed HTTP, approval, records, continuous refresh, 390/360 screens: use only a temporary server and fake providers
node scripts/dev/state-summary-shots.mjs
# Reading 20k deliveries linked to a project: temporary in-memory Store
node scripts/dev/state-summary-benchmark.mjs
```

Do the final regression run on the same Node version as the runtime that will run the program; the minimum requirement is 24.19. For screenshots, record a readable viewport size and the position of the section you need. Use ignored artifacts together with reproducible scripts, behavior tests and written records.

## Documents and operations

- When you change structure, state, ports, APIs or invariants, update ARCHITECTURE too. For user entry points, commands and security settings, update the corresponding contract in README/UX, RUNNING and EXTERNAL_ACCESS respectively. Do not write past designs or experiments into these documents as if they were the current contract.
- When updating a running installation, run it from a separate checkout of a reviewed commit. First make a consistent private backup of the database and stream database and a copy of the necessary material, then confirm a clean shutdown → start → authenticated read smoke test and continued running.
- Builds and verification are run locally; the project does not rely on GitHub Actions for them.
