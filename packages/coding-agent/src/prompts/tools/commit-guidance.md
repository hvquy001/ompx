
Commit through the eval `commit` namespace (`d = await commit.draft()`, then `await d.commit("subject", ["- body"])`) instead of `git add`/`git commit`: it picks only the lines you and your subagents wrote and leaves other agents' staged and unstaged work alone. To commit some paths only, call `await d.only(*globs)` before `d.commit`.
