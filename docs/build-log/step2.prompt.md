Implement step 2 of the "Build order" section in docs/SPEC.md, following AGENTS.md. Earlier steps are already in the repo; read the existing code first and build on it.

Notes on Omega 1.9.0:
- Install the pinned packages and learn the real API from their type definitions and README files under node_modules/@future-agi/, not from memory. Verify every Omega call you write against those types.
- Workflow checkpoints are not persisted by the framework: persist them from the runner's onEvent callback ("workflow.checkpointed"), and resume with runner.resume(workflow, { input }, { checkpoint }).
- The step that was in flight when a process died runs again on resume, so make side effects idempotent.
- maxSupersteps defaults to 64 and subagent timeoutMs to 120000; set both explicitly.
- Subagent child processes get a stripped environment; pass needed variables explicitly.

When done: npm run check must pass. Commit in small logical commits and push to origin main. Finish with a short summary of what you built and anything you could not finish.
