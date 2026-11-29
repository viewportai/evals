# docs/assets/cli-run.gif: `viewport-evals run` on the approval-gate case, failing on the invariant.
# Run through scripts/capture-visuals.mjs, which builds /tmp/demo/campaign-agent and sets HOME=/tmp/demo, USER=demo.
Output docs/assets/cli-run.gif

Set Shell bash
Set FontSize 15
Set Width 1400
Set Height 460
Set Padding 24
Set Theme "Builtin Dark"
Set TypingSpeed 35ms

Hide
Type "cd /tmp/demo/campaign-agent && export PATH=$PWD/node_modules/.bin:$PATH PS1='$ ' && clear"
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
