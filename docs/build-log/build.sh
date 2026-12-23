#!/usr/bin/env bash
# Drives Tirion through the build order in docs/SPEC.md, one headless run per step.
export PATH="$HOME/.local/bin:$PATH" TIRION_DISABLE_UPDATE_CHECK=1 TIRION_DISABLE_TELEMETRY=1 TIRION_DISABLE_TRACE_UPLOADS=1
export OMEGA_NO_UPDATE_CHECK=1 OMEGA_NO_AUTO_UPDATE=1 OMEGA_TELEMETRY=0
cd ~/night-shift-crew || exit 1
log() { echo "$(date -u +%FT%TZ) $*" | tee -a ~/builds/build.log; }
for step in ${STEPS:-1 2 3 4 5 6}; do
  [ -f ~/builds/step$step.done ] && continue
  cat > ~/builds/step$step.prompt <<P
Implement step $step of the "Build order" section in docs/SPEC.md, following AGENTS.md. Earlier steps are already in the repo; read the existing code first and build on it.

Notes on Omega 1.9.0:
- Install the pinned packages and learn the real API from their type definitions and README files under node_modules/@future-agi/, not from memory. Verify every Omega call you write against those types.
- Workflow checkpoints are not persisted by the framework: persist them from the runner's onEvent callback ("workflow.checkpointed"), and resume with runner.resume(workflow, { input }, { checkpoint }).
- The step that was in flight when a process died runs again on resume, so make side effects idempotent.
- maxSupersteps defaults to 64 and subagent timeoutMs to 120000; set both explicitly.
- Subagent child processes get a stripped environment; pass needed variables explicitly.

When done: npm run check must pass. Commit in small logical commits and push to origin main. Finish with a short summary of what you built and anything you could not finish.
P
  for attempt in 1 2 3; do
    log "step $step attempt $attempt started"
    TIRION_SESSION_EXPORT_FILE=~/builds/step$step.session.json tirion --prompt @"$HOME/builds/step$step.prompt" \
      --mode build --access workspace --allow-network --prompt-permission-mode allow-and-record \
      --timeout 5400 --format result-json --result-file ~/builds/step$step.result.json \
      > ~/builds/step$step.out 2> ~/builds/step$step.err
    code=$?
    log "step $step attempt $attempt exit $code"
    [ $code -eq 0 ] && { touch ~/builds/step$step.done; break; }
    [ $code -eq 75 ] && { sleep $((attempt * 30)); continue; }
    break
  done
  [ -f ~/builds/step$step.done ] || { log "step $step failed, stopping"; exit 1; }
done
log "all steps done"
