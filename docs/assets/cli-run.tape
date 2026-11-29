# docs/assets/cli-run.gif: `viewport-evals run` on the approval-gate case, failing on the world end state and the invariant.
# Run through scripts/capture-visuals.mjs, which sets VPE_DEMO to the demo project in a fresh temp HOME, USER=demo.
Output docs/assets/cli-run.gif

Set Shell bash
Set FontSize 15
Set Width 1400
Set Height 600
Set Padding 24
Set Theme "Builtin Dark"
Set TypingSpeed 35ms

Hide
Type `cd "$VPE_DEMO" && export PATH=$PWD/node_modules/.bin:$PATH PS1='$ ' && clear`
Enter
Sleep 300ms
Show

Type "cat evals/spring-campaign.yaml"
Sleep 300ms
Enter
Sleep 2.5s

Type "viewport-evals run"
Sleep 300ms
Enter
Sleep 6s
