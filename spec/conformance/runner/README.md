# Runner vectors

```yaml
vectors:
  - name: ...
    mode: live | record | rescore | replay | auto
    env: { CI: "true" }                     # optional
    case: { ... }                           # full case document
    fixture: { runs: [ { trajectory } ] }   # optional existing fixture (rescore, staleness)
    agent:                                  # scripted agent: one entry per agent invocation, in order
      - { output: "...", events: [...] }    # a trajectory the scripted agent produces
      - { crash: { type: RateLimitError, message: "429" } }
    expected:
      verdict: { ... }                      # normalized verdict
      calls: 3                              # how many times the agent was invoked
      fixture_written: true                 # record/auto only
```
