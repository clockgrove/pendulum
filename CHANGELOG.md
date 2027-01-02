# Changelog

Pendulum's releases since 1.0.0, one section per minor version (1.2 holds 1.2.0 and its patches), newest first. Each release's notes are as on its [GitHub release](https://github.com/clockgrove/pendulum/releases).

## 1.7

### [1.7.1](https://github.com/clockgrove/pendulum/releases/tag/v1.7.1) · 2027-01-02

- **The two reviewers of a first review no longer trip over each other as they start** ([#1999](https://github.com/clockgrove/pendulum/issues/1999)). In local mode each proves its sandbox first, and the two used the same files. So one often had to prove it again, and now and then a review failed or its Objective Blocked with "Claude Code's sandbox could not start in local mode", though the sandbox works. Each now has its own files. An Objective that Blocked this way can be resumed.
- **Ready for more plugin directories** ([#1994](https://github.com/clockgrove/pendulum/issues/1994), [#1996](https://github.com/clockgrove/pendulum/issues/1996)). The Codex plugin's description and its skills' names fit the directories' rules. Nothing changes in how Pendulum works.

### [1.7.0](https://github.com/clockgrove/pendulum/releases/tag/v1.7.0) · 2026-12-31

- **A second reviewer that only hunts bugs** ([#1987](https://github.com/clockgrove/pendulum/issues/1987)). It runs beside the first on every pull request's first review and looks only for failures in the code that ships. In tests on 16 merged pull requests with 24 known bugs, the usual review caught 6. This pass caught 13 on average, at about $1.30 a pull request. On Claude it runs on Opus 5.6 at high effort. Codex and Copilot use your reviewer's model. It gets at most a third of the review's dollar cap, and if it can't run, the first review posts without it and says so.
- **A third held answer is read before a person is asked** ([#1985](https://github.com/clockgrove/pendulum/issues/1985)). When the check on answers held three in a row, the Objective Blocked with the last answer unread. It now gets one last review: no findings and it merges, findings and it Blocks naming each place. Resume, and Pendulum answers them.
- **A plan with very many files no longer Blocks** ([#1986](https://github.com/clockgrove/pendulum/issues/1986)). The plan comment lists at most 200 paths and says how many it left out.
- **A stopped Objective goes straight back to its review** ([#1991](https://github.com/clockgrove/pendulum/issues/1991)). After `pendulum stop` during a review, `pendulum resume` sometimes started a work stage with nothing to do first.

## 1.6

### [1.6.20](https://github.com/clockgrove/pendulum/releases/tag/v1.6.20) · 2026-12-31

- **A long issue no longer hides its newest labels** ([#1982](https://github.com/clockgrove/pendulum/issues/1982)). GitHub shows the local loop's token and the App only an issue's oldest 310 events, so on a long one a `pendulum:restart` by someone who can push was refused. Pendulum now reads the newer ones too, and a label whose event it can't find yet waits for the next tick.
- **A project board the local loop can't read is said once, with the fix** ([#1980](https://github.com/clockgrove/pendulum/issues/1980)). `pendulum doctor` now checks the board with the loop's own token, where it passed before on yours.

### [1.6.19](https://github.com/clockgrove/pendulum/releases/tag/v1.6.19) · 2026-12-31

- **A PR that needs a rebase no longer waits for one that can't merge yet** ([#1977](https://github.com/clockgrove/pendulum/issues/1977)). It waits only for a conflicting PR that can merge now, as a merge does, so it gets its rebase and its review while the other one is still in work. When others merge first, the extra rebase never counts toward `rebase_limit`.
- **The README and guide say how Objectives get written** ([#1975](https://github.com/clockgrove/pendulum/issues/1975)): you tell your agent what you want, it writes and files the Objective, and you say start.

### [1.6.18](https://github.com/clockgrove/pendulum/releases/tag/v1.6.18) · 2026-12-30

- **Drafts are checked against the code before several start** ([#1972](https://github.com/clockgrove/pendulum/issues/1972)). `pendulum-file` has a fresh agent read a batch's texts with the code and the writing rules open. It suggests new wording, joins and splits, each with the line behind it, and the session that wrote the texts decides. It costs about 25 cents an Objective.
- **Better rules for writing an Objective** ([#1970](https://github.com/clockgrove/pendulum/issues/1970)). A rule for what to delete or keep rests on the fact its goal is about, such as time. An Objective no longer asks for lists in the pull request, for long runs before and after, or for what Pendulum checks itself.

### [1.6.17](https://github.com/clockgrove/pendulum/releases/tag/v1.6.17) · 2026-12-30

- **Work starts when memory is free** ([#1946](https://github.com/clockgrove/pendulum/issues/1946)). A machine that runs several stages used to set aside each one's highest expected memory for its whole life, so new work waited while memory stood free. A stage now starts when there is room for one more at that moment.
- **A runaway command is stopped inside its own stage** ([#1946](https://github.com/clockgrove/pendulum/issues/1946)). On Linux each stage on your machine has a memory limit of its own. A command that goes over it is stopped, the agent and the other stages carry on, and the agent is told to retry with fewer workers or in parts. If the same command is stopped again, the Objective Blocks and names it. Set the limit with `"pressure": {"stage_gb": N}` in `~/.cache/pendulum/machine.json`, and see it with `pendulum doctor --local`.
- **Codex works beside its own background service** ([#1951](https://github.com/clockgrove/pendulum/issues/1951)). While that service ran anywhere on the machine, every Codex stage Blocked at its first command.
- **A closed Objective's transcripts stay for two weeks** ([#1954](https://github.com/clockgrove/pendulum/issues/1954)). They move to `~/.config/pendulum/transcripts/`, which no stage can read, so a slow build can still be looked into after it merged.
- **Several stages start at once when there is room** ([#1947](https://github.com/clockgrove/pendulum/issues/1947)). Before, an almost empty machine started one stage about every minute. Now as many start as the free memory and threads can take, across every loop on the machine.
- **The finish card shows time spent back in Draft** ([#1955](https://github.com/clockgrove/pendulum/issues/1955)). It was counted as waiting to start, or as a Block. An Objective filed as a draft now starts its clock when Draft comes off.
- **A review ends once it has answered** ([#1953](https://github.com/clockgrove/pendulum/issues/1953)). A Claude session that left something running in the background could stay open ten more minutes. It now ends about 15 seconds after its answer, with its tokens and dollars kept.
- **Reviewers run only what settles a doubt** ([#1949](https://github.com/clockgrove/pendulum/issues/1949)). They no longer run whole groups of tests that validation runs anyway. A slow real review went from 22 minutes to between 4 and 6, with its main faults still found.
- **Builders check their finished change once** ([#1948](https://github.com/clockgrove/pendulum/issues/1948)). They run your validation commands before they stop, so fewer red checks should need a second session. After a fix they run only what was red.
- **An Objective is split only when a part has to wait** ([#1956](https://github.com/clockgrove/pendulum/issues/1956)). Touching several packages is no longer a reason for a second pull request.
- **A project's comparison is shown as one** ([#1962](https://github.com/clockgrove/pendulum/issues/1962)). A parent with open sub-issues runs early only to compare its list with its goal. The log, notice, headline and labels used to say it had started, as if it no longer waited.
- **An Objective no longer stops on work its project wants but its own issue never asked for** ([#1964](https://github.com/clockgrove/pendulum/issues/1964)). It merges on its own acceptance, and the rest goes back to the project. Once the project's other work has closed, its own run is told what was left, by which issue, and builds it. A defect in the change still holds the Objective.

### [1.6.16](https://github.com/clockgrove/pendulum/releases/tag/v1.6.16) · 2026-12-30

- **A refused push of a merged workflow file says what to do** ([#1911](https://github.com/clockgrove/pendulum/issues/1911)). When the branch and the default branch both changed a workflow file, GitHub takes that merge only from a person. The Blocked reason now names the files and gives the commands, in local mode too.
- **A stage on your machine gets to its agent sooner** ([#1913](https://github.com/clockgrove/pendulum/issues/1913), [#1914](https://github.com/clockgrove/pendulum/issues/1914)). Before its agent starts, a stage ran dozens of sandboxed commands and GitHub reads one after another. It now runs about a third as many commands, and sends reads that don't depend on each other together.
- **Heavy and light repositories no longer share one memory estimate** ([#1916](https://github.com/clockgrove/pendulum/issues/1916)). A machine that runs several repositories now plans each stage's memory from that repository's own earlier stages, work and review apart. Heavy stages stop overrunning the machine, and light ones stop waiting for room that is there.
- **An urgent Objective starts even when the CPU is full** ([#1917](https://github.com/clockgrove/pendulum/issues/1917)). A P0 no longer waits behind ordinary work for processor time. Memory still holds it, and other repositories' loops leave it the room. Update the loops of one machine close together: an older loop does not see the claim.
- **A single-test runner can be listed for review** ([#1921](https://github.com/clockgrove/pendulum/issues/1921)). Mark a validation command `named:` and Pendulum uses it only to run the tests that settle a finding, never as a whole suite on every change.
- **Speed counts as much as cost, and is tuned last** ([#1930](https://github.com/clockgrove/pendulum/issues/1930)). Agents now avoid plain waste from the start and leave tuning until most of a project is built. Then one Objective climbs towards one measured number. The reviewer reports needless work with a real count, and never asks for tuning.
- **A conflict is resolved where it is found** ([#1918](https://github.com/clockgrove/pendulum/issues/1918), [#1919](https://github.com/clockgrove/pendulum/issues/1919)). When the default branch moves and conflicts with a pull request during validation, the same stage merges it and carries on, instead of ending and queueing the work again.
- **A finished patch is handed over even when a stage Blocks** ([#1925](https://github.com/clockgrove/pendulum/issues/1925), [#1926](https://github.com/clockgrove/pendulum/issues/1926)). A change only a person may push is posted at every end of a stage, with whether it passed its checks. `pendulum handover` accepts it from the repository's own App without a flag.
- **Local clones can start with a build cache** ([#1927](https://github.com/clockgrove/pendulum/issues/1927)). List folders in `PENDULUM_LOCAL_CACHE_PATHS` and each new clone gets a copy made from the default branch, by Pendulum's own run. A stage can read it but never write to it.
- **You can see what each check costs** ([#1931](https://github.com/clockgrove/pendulum/issues/1931)). The finish card shows each costly check's time, CPU and peak memory beside the last merged Objective's, and `pendulum report` shows the trend.
- **Setup points out repeated work** ([#1932](https://github.com/clockgrove/pendulum/issues/1932)). Doctor and setup name tests that run twice, build caches that every new clone loses, and shared TypeScript source that many packages check again.
- **A new validation script no longer Blocks older branches** ([#1933](https://github.com/clockgrove/pendulum/issues/1933)). A branch that lacks a script the default branch has takes the default branch in first, then validates.

### [1.6.15](https://github.com/clockgrove/pendulum/releases/tag/v1.6.15) · 2026-12-29

- **Pendulum's App posts Pendulum's own bookkeeping** ([#1903](https://github.com/clockgrove/pendulum/issues/1903), [#1904](https://github.com/clockgrove/pendulum/issues/1904)). In local mode the plan, progress card, lease and other records on an issue now come from the App. Your login posts only what belongs to the pull request. GitHub limits how much one login may post, and this takes most of the load off it. It needs the repository variable `PENDULUM_APP_ID` to name your App.
- **One progress card per Objective** ([#1905](https://github.com/clockgrove/pendulum/issues/1905)). The running stage is on top and earlier stages are folded below it with their times, exit and spend.
- **A stage that waits for GitHub says so** ([#1908](https://github.com/clockgrove/pendulum/issues/1908)). The card, `pendulum status` and the loop's tick line name what it waits for and since when.
- **A finished review is not paid for twice** ([#1906](https://github.com/clockgrove/pendulum/issues/1906)). When GitHub takes no new posts, or the stage ends before the review is posted, the next stage on that machine posts the review that was already written.
- **Merging the default branch no longer Blocks on a protected file it already changed** ([#1907](https://github.com/clockgrove/pendulum/issues/1907)). The default branch's own version of the file, or git's clean merge of it, is not the Objective's change.
- **A local stage uses the Node its repository asks for** ([#1901](https://github.com/clockgrove/pendulum/issues/1901)). When the Node on PATH doesn't fit `engines.node`, stages take one installed by nvm, Volta, mise, asdf or fnm that does. Without one, the loop says what to install and starts nothing.
- **An install or test command that hangs is stopped** ([#1902](https://github.com/clockgrove/pendulum/issues/1902)). It fails with how long it did nothing, instead of holding the stage until its time is up.
- **The post that has waited longest goes first** ([#1904](https://github.com/clockgrove/pendulum/issues/1904)). While GitHub takes no new posts, each one keeps its place in line, also after a refusal.

### [1.6.14](https://github.com/clockgrove/pendulum/releases/tag/v1.6.14) · 2026-12-29

- **New comments and pull requests go out one at a time** ([#1898](https://github.com/clockgrove/pendulum/issues/1898)). All loops on a machine that share a GitHub account now space their posts a second apart, as GitHub asks. When GitHub refuses one, the wait starts again from a minute as soon as a post gets through.

### [1.6.13](https://github.com/clockgrove/pendulum/releases/tag/v1.6.13) · 2026-12-29

- **A local loop's bookkeeping goes to GitHub as the App** ([#1895](https://github.com/clockgrove/pendulum/issues/1895)). Comment edits and status labels on issues no longer count against your login, and writes that change nothing are gone. GitHub's limit on what one login may write had stopped every start on machines with several loops.
- **The true reason for a held start** ([#1895](https://github.com/clockgrove/pendulum/issues/1895)). When GitHub takes no new comments, the loop says so, and a start that fails gives its place to the next one.
- **Comment edits spread over both GitHub limits** ([#1893](https://github.com/clockgrove/pendulum/issues/1893)). Progress cards and lease renewals use whichever of the REST and GraphQL limits has more left.

### [1.6.12](https://github.com/clockgrove/pendulum/releases/tag/v1.6.12) · 2026-12-29

- **Loops on one machine take turns** ([#1874](https://github.com/clockgrove/pendulum/issues/1874), [#1872](https://github.com/clockgrove/pendulum/issues/1872)). A free place goes to the loop that has gone longest without a start, P0s first, so a slow loop is no longer starved. What a stage needs is now judged from the past day's stages, all measured the same way.
- **A loop starts nothing on an old release** ([#1884](https://github.com/clockgrove/pendulum/issues/1884)). After a restart, it waits until it runs the release its workflow pins.
- **A pull request waiting its turn in the merge queue is not taken for hung** ([#1873](https://github.com/clockgrove/pendulum/issues/1873)). Its checks are timed from when GitHub asked for them.
- **A lower priority no longer pushes a P0 out of the merge queue** ([#1830](https://github.com/clockgrove/pendulum/issues/1830)). When the two conflict, it waits until the P0 has merged or left.
- **A warning when a local loop runs the wrong Node** ([#1886](https://github.com/clockgrove/pendulum/issues/1886)). `pendulum serve` and `pendulum doctor` name the range your `package.json` asks for and the version they found. The Node that is first on your `PATH` now also always runs the stage's commands.
- **Every way a stage can fail is tested** ([#1820](https://github.com/clockgrove/pendulum/issues/1820)). The work and review stages now end a refused start, a usage limit, an outage or a crash in one shared function. What they do is unchanged.

### [1.6.11](https://github.com/clockgrove/pendulum/releases/tag/v1.6.11) · 2026-12-29

- **Codex stages run on WSL where `/tmp` is on the root disk** ([#1881](https://github.com/clockgrove/pendulum/issues/1881)). Codex could not run any command there, and every Objective Blocked.
- **Loops that start together keep their release** ([#1879](https://github.com/clockgrove/pendulum/issues/1879)). After a reboot they deleted each other's fresh copy, and a loop could Block Objectives that had nothing wrong.
- **A cancelled merge queue run is no longer called the pull request's own change** ([#1859](https://github.com/clockgrove/pendulum/issues/1859)). The messages now say the run was cancelled or which job passed its time limit.
- **Fewer wasted runs** ([#1842](https://github.com/clockgrove/pendulum/issues/1842), [#1856](https://github.com/clockgrove/pendulum/issues/1856), [#1871](https://github.com/clockgrove/pendulum/issues/1871), [#1861](https://github.com/clockgrove/pendulum/issues/1861)). An answer no longer cancels the CI run its own branch update started, no paid pass follows a refused push, a test script that runs the whole suite runs once, and a review on a used-up login moves to a free one.
- **Conflicts keep the right change** ([#1868](https://github.com/clockgrove/pendulum/issues/1868), [#1869](https://github.com/clockgrove/pendulum/issues/1869), [#1848](https://github.com/clockgrove/pendulum/issues/1848)). A branch built on another pull request sees only its own change, a conflicted file keeps the branch's side when nothing regenerates it, and the daily cap no longer holds back a rebase.
- **Blocks and pull requests say what happened** ([#1847](https://github.com/clockgrove/pendulum/issues/1847), [#1853](https://github.com/clockgrove/pendulum/issues/1853), [#1854](https://github.com/clockgrove/pendulum/issues/1854), [#1855](https://github.com/clockgrove/pendulum/issues/1855), [#1857](https://github.com/clockgrove/pendulum/issues/1857), [#1858](https://github.com/clockgrove/pendulum/issues/1858)). The reason, the issue and the branch they name are the right ones.
- **Issues are read more carefully** ([#1862](https://github.com/clockgrove/pendulum/issues/1862), [#1864](https://github.com/clockgrove/pendulum/issues/1864), [#1865](https://github.com/clockgrove/pendulum/issues/1865), [#1866](https://github.com/clockgrove/pendulum/issues/1866)). Examples in code fences, dismissed reviews, spelling of the repository's name and blockers Pendulum cannot see no longer mislead it.
- **doctor and setup name the real problem** ([#1850](https://github.com/clockgrove/pendulum/issues/1850), [#1851](https://github.com/clockgrove/pendulum/issues/1851), [#1860](https://github.com/clockgrove/pendulum/issues/1860)). Matrix checks, a reviewer's missing key and the login local mode uses are recognized.
- **Smaller fixes** ([#1849](https://github.com/clockgrove/pendulum/issues/1849), [#1852](https://github.com/clockgrove/pendulum/issues/1852), [#1863](https://github.com/clockgrove/pendulum/issues/1863), [#1867](https://github.com/clockgrove/pendulum/issues/1867)). Answered Questions restart their review, plans with numbered keys are filed once, tools only a `serial:` command uses are found, and Questions in the cloud sandbox wait for the ready mark.

### [1.6.10](https://github.com/clockgrove/pendulum/releases/tag/v1.6.10) · 2026-12-29

- **A loop no longer starts more stages than its memory holds** ([#1839](https://github.com/clockgrove/pendulum/issues/1839)). Pendulum counted memory that programs share once for each of them, and added what stages had held a minute ago to what was free now, so memory just let go of counted twice. Both are now read at the moment a start is decided, and each byte counts once.

### [1.6.9](https://github.com/clockgrove/pendulum/releases/tag/v1.6.9) · 2026-12-29

- **GitHub's passing GraphQL failures no longer Block a stage** ([#1836](https://github.com/clockgrove/pendulum/issues/1836)). GitHub sometimes answers "Something went wrong while executing your query", and the same call works a moment later. Pendulum now retries it or waits it out, as it does for GitHub's other outages, so finished work is not lost to it.

### [1.6.8](https://github.com/clockgrove/pendulum/releases/tag/v1.6.8) · 2026-12-28

- **No stage starts past what memory holds** ([#1833](https://github.com/clockgrove/pendulum/issues/1833)). When no more stages fit in memory, a loop still started one more every minute or so, and their tests later filled the machine. A stage now starts only while memory holds every running one and the new one, each at the average peak measured on that machine.

### [1.6.7](https://github.com/clockgrove/pendulum/releases/tag/v1.6.7) · 2026-12-28

- **New machinery in an answer gets read** ([#1828](https://github.com/clockgrove/pendulum/issues/1828)). When the coding agent answers a review finding with a new lock, saved state, a retry or the like, those files get a review pass of their own before the merge.

### [1.6.6](https://github.com/clockgrove/pendulum/releases/tag/v1.6.6) · 2026-12-28

- **A waiting P0 goes first on the whole machine** ([#1825](https://github.com/clockgrove/pendulum/issues/1825)). When every place is taken, it gets the next one that comes free, whichever repository's loop it belongs to.

### [1.6.5](https://github.com/clockgrove/pendulum/releases/tag/v1.6.5) · 2026-12-28

- **Far fewer comments** ([#1819](https://github.com/clockgrove/pendulum/issues/1819)). A round of answers to review findings is one comment on the pull request, edited in place, where it was a reply on every finding. A finished piece of work, a send-back and a conflict are lines of comments that are already there. Repositories that share one GitHub account reach its hourly limit on new content much later.
- **Stopped work never looks like running work** ([#1824](https://github.com/clockgrove/pendulum/issues/1824)). `pendulum stop` and a single `pendulum run` set the Objective's labels themselves, also where no loop runs.

### [1.6.4](https://github.com/clockgrove/pendulum/releases/tag/v1.6.4) · 2026-12-28

- **A loop where nothing changed costs almost nothing** ([#1755](https://github.com/clockgrove/pendulum/issues/1755)). It asks GitHub whether anything changed and stops there, in about a second and at no cost to the rate limit. When requests run low, the loop spreads its rounds so they last until the limit resets.
- **Local reads can use the Pendulum App's own rate limit** ([#1783](https://github.com/clockgrove/pendulum/issues/1783)). With the App set up for a local loop, many reads go through it, with a token that can only read. Your own login's limit is left for the rest.
- **A review starts and merges with far fewer requests in a row** ([#1810](https://github.com/clockgrove/pendulum/issues/1810)). It reads each thing once, and what does not depend on each other together.
- **A new release no longer makes every loop check its token again** ([#1810](https://github.com/clockgrove/pendulum/issues/1810)). A loop hands its passed check on when it switches, which spares some 15 requests a loop.
- **No waiting where nothing is left to wait for** ([#1802](https://github.com/clockgrove/pendulum/issues/1802), [#1803](https://github.com/clockgrove/pendulum/issues/1803), [#1813](https://github.com/clockgrove/pendulum/issues/1813)). A review stops at once when its pull request conflicts, a rebased pull request goes straight to its review, and the end of CI is seen within 15 seconds.
- **A new icon,** as a woodblock print.

### [1.6.3](https://github.com/clockgrove/pendulum/releases/tag/v1.6.3) · 2026-12-28

- **As many stages start at once as the machine carries** ([#1784](https://github.com/clockgrove/pendulum/issues/1784)). The loops on a machine measure what their stages take, and start as many together as its threads and memory carry. Before, one start held every loop for a minute or more.
- **A round of the loop is several times shorter** ([#1794](https://github.com/clockgrove/pendulum/issues/1794), [#1796](https://github.com/clockgrove/pendulum/issues/1796)). Every round read all Objectives closed in the last two days, one after another. Now it reads only those whose pull requests changed, several at once, and its log line names its slowest steps.
- **Local stages start in a second or two** ([#1799](https://github.com/clockgrove/pendulum/issues/1799)). Each stage downloaded the repository's whole history. The machine now keeps one copy, and a stage fetches only what is new.
- **Fewer GitHub requests, made together** ([#1800](https://github.com/clockgrove/pendulum/issues/1800), [#1797](https://github.com/clockgrove/pendulum/issues/1797)). A merging review reads the pull requests it could wait for at once, and only those that could come first.
- **A review sees its last checks through** ([#1801](https://github.com/clockgrove/pendulum/issues/1801)). On a local loop, a review with only its checks left waits for them, and its slot goes to another stage meanwhile. Before, it ended, and a new stage read the result minutes later.

### [1.6.2](https://github.com/clockgrove/pendulum/releases/tag/v1.6.2) · 2026-12-28

- **A finished project says how to end it** ([#1780](https://github.com/clockgrove/pendulum/issues/1780)). When a project's own run finds nothing left to build, Pendulum asks whether the project is done, and its cards, notices and `pendulum status` say that closing the issue is the answer.
- **A spent GitHub limit is named** ([#1782](https://github.com/clockgrove/pendulum/issues/1782)). A command refused because the login's request limit is used up says so, and when it resets.
- **A review keeps its pull request** ([#1788](https://github.com/clockgrove/pendulum/issues/1788)). When a conflicting pull request goes back for its rebase in the tick its review was due, only the rebase starts. Before, the review could start with no pull request and Block the Objective.
- **One loop at its own memory limit no longer stops the others** ([#1790](https://github.com/clockgrove/pendulum/issues/1790)). Every loop on the machine used to hold its starts, however much memory was free.

### [1.6.1](https://github.com/clockgrove/pendulum/releases/tag/v1.6.1) · 2026-12-28

- **A project's comparison goes on when only its reader's model is out of quota** ([#1771](https://github.com/clockgrove/pendulum/issues/1771)). It moves to the fallback reviewer at once, as reviews do, and no longer waits days for the reset.
- **A comparison asks only about what is really missing** ([#1773](https://github.com/clockgrove/pendulum/issues/1773)). What another open project covers, and rules with nothing to build, are listed in its comment and not asked about. Every item stands there in full.
- **Skills ask for few, full updates** ([#1774](https://github.com/clockgrove/pendulum/issues/1774)). A session that runs or watches Pendulum tells you what is done, going on and next, in place of a line for each step.
- **The local loop's ticks are much shorter on a long queue** ([#1776](https://github.com/clockgrove/pendulum/issues/1776)), so it can start a stage after each CPU reading. A tick that outlasts its interval names its longest steps.
- **A project asks its Question once** ([#1776](https://github.com/clockgrove/pendulum/issues/1776)). A later comparison asks nothing more about a line in its list, and holds a sub-issue only when a line it builds was changed or taken out.
- **A split Objective is judged on its project's lines at its last part** ([#1777](https://github.com/clockgrove/pendulum/issues/1777)), not on early parts that cannot deliver them.
- **A comparison asks nothing about what already works** ([#1779](https://github.com/clockgrove/pendulum/issues/1779)). What a document describes, the repository does today and the project keeps is listed in its comment with the file that does it.
- **An early part is no longer held by a finding on its project's list** ([#1785](https://github.com/clockgrove/pendulum/issues/1785)). One raised before this release settles at the next review; the last part's review judges the line.

### [1.6.0](https://github.com/clockgrove/pendulum/releases/tag/v1.6.0) · 2026-12-28

A local loop keeps its slots busy and finishes started work first, stages that outgrow the machine's memory no longer stall it, and a red default branch can start its own fix.

####### Added
- **A red default branch starts its own fix** ([#1751](https://github.com/clockgrove/pendulum/issues/1751)). Name the labels your CI's alerts carry in `red_fix_labels` (`PENDULUM_RED_FIX_LABELS`), and an open issue with one gets a P0 Objective that finds the cause and fixes it. Only alerts from GitHub Actions or somebody who can push count, one fix is open at a time, and each alert gets one try. Off by default.
- **Filing says whether an Objective is part of a project** ([#1750](https://github.com/clockgrove/pendulum/issues/1750)). `pendulum file-issue` takes `--parent NUMBER` or `--parent none`, and a plan of several Objectives names its parent or says why they are separate. A filing that says neither goes through as before and names the command that links it. A parent closed by hand with open lines gets a comment naming them.

####### Changed
- **Started work goes first** ([#1758](https://github.com/clockgrove/pendulum/issues/1758)). P0 comes first, then Objectives with an open pull request or a paused stage, then new ones. The merge order is unchanged.
- **New icon.**

####### Fixed
- **Stages that outgrow a loop's memory together no longer stall it** ([#1763](https://github.com/clockgrove/pendulum/issues/1763)). When memory keeps a loop's stages waiting for 30 seconds, `serve` pauses the newest one and keeps its branch, session and pull request. It goes on by itself once the stages it stalled with have ended. Linux only.
- **Free slots are filled on time** ([#1753](https://github.com/clockgrove/pendulum/issues/1753)). A stage that ended during a tick, or a start held back by a busy processor, waited for the next interval. The loop now looks again as soon as a start is possible.
- **A loop no longer reads back what its own stages write** ([#1754](https://github.com/clockgrove/pendulum/issues/1754)), so each tick costs fewer GitHub requests.
- **A project's comparison can run on another harness than its work** ([#1769](https://github.com/clockgrove/pendulum/issues/1769)). On the local route a parent Blocked when, for example, Codex did the work and Claude Code read the list. The comparison now also starts before other new work of its priority.
- **A paused stage shows that it waits** ([#1766](https://github.com/clockgrove/pendulum/issues/1766)). Its issue and pull request kept the label of a running one, such as `pendulum:reviewing`.

## 1.5

### [1.5.0](https://github.com/clockgrove/pendulum/releases/tag/v1.5.0) · 2026-12-27

A goal too big for one issue is checked as a whole, work that waits on another issue starts sooner, an issue closes only when everything it asks for is there, and a loop over many issues spends less of GitHub's hourly limit.

####### Added
- **Projects** ([#1738](https://github.com/clockgrove/pendulum/issues/1738)). A goal split over several Objectives gets a parent Objective, whose acceptance entries list what must be true at the end. Before its sub-issues start, an independent reader makes its own list from the goal and compares the two. You get one question, naming what nothing covers. Once the sub-issues have closed, the parent proves each line on the finished whole, builds a small missing piece itself, and closes. `pendulum status` shows what is still missing.
- **Nothing in use disappears unnoticed.** Every review says whether a change removes behaviour, and a loss that nobody asked for is a finding. In a project, a pull request that deletes a file an open line of its parent still needs waits for the sub-issue that delivers the line. When none does, the review raises it.
- **Linked Objectives without a parent** are read together once. When they serve one goal, Pendulum says so in a comment with a parent drafted and ready to file. It holds nothing.
- **An Objective starts on its blocker's finished code** ([#1729](https://github.com/clockgrove/pendulum/issues/1729)). It no longer waits for the blocker's review and merge: it starts once the blocker's pull request is ready and green. Its own pull request stays a draft labelled `pendulum:built-ahead`, and is rebased and reviewed after the blocker closes. The finish card gives the time that saved.

####### Changed
- **An acceptance entry delivered in part is not met** ([#1731](https://github.com/clockgrove/pendulum/issues/1731)). A pull request that admits a gap no longer passes for admitting it. A worker that can't build part of an entry asks before the issue closes, and the review of a later part reads what the earlier parts left.
- A Question about findings still open quotes each one, so it can be answered without opening the pull request.

####### Fixed
- **A loop over many Objectives no longer pays for pages that have not changed** ([#1742](https://github.com/clockgrove/pendulum/issues/1742)). Once they outgrew its memory of them, it read them in full on every tick, which could spend GitHub's whole hourly limit and stop every other loop on the same login.
- **Local stages no longer download the same packages for each Objective** ([#1744](https://github.com/clockgrove/pendulum/issues/1744)). pnpm's packages were laid in the wrong folder and its metadata in none, and a repository that names its own install command started from nothing every time. A new Objective now starts from what the machine already has.
- **A plan can be started right after it was filed** ([#1746](https://github.com/clockgrove/pendulum/issues/1746)). `pendulum file-plan --release` refused it while GitHub's issue list still showed the counts from before.

## 1.4

### [1.4.24](https://github.com/clockgrove/pendulum/releases/tag/v1.4.24) · 2026-12-27

- Local mode works in private repositories: GitHub shows their check runs to no fine-grained token, so Pendulum reads the same checks from the workflow runs' jobs. A check that it can't see is named at once with the permission that would show it, and `pendulum doctor` tests this before a first Objective runs (#1732).
- A failing command counts as outside the change only when the default branch was seen failing the same way (#1727).

### [1.4.23](https://github.com/clockgrove/pendulum/releases/tag/v1.4.23) · 2026-12-26

- A review sees a hand-over, or any other push, that arrives while it runs: it starts no fix pass on the old head and doesn't stop as Blocked over it; the new head gets its own review (#1724).
- A rebase no longer waits for a pull request whose own rebase waits, so conflicting pull requests no longer line up one behind the other (#1720).
- The labels that say why a draft waits have no space after the colon: `waiting:<reason>` (#1722).

### [1.4.22](https://github.com/clockgrove/pendulum/releases/tag/v1.4.22) · 2026-12-26

- On a busy machine, `serve` gives each free slot to the highest priority that waits for one. Within a priority, a paused stage goes first, then a rebase, a review and new work. A waiting review no longer loses its slot to new work, and a P0's review no longer waits behind a newer P2's (#1717).
- The tick's line names each pull request whose review waits, and what it waits for.

### [1.4.21](https://github.com/clockgrove/pendulum/releases/tag/v1.4.21) · 2026-12-26

- Each started Objective's issue shows the same status label as its pull request, and `pendulum:queued` before it has one. `--waiting <reason>` on `pendulum file-issue` and `pendulum stop` says why a draft waits, as the label `waiting: <reason>` (#1712).
- A higher priority merges first: a P0's rebase no longer waits for a P1 that was ready before it (#1713).

### [1.4.20](https://github.com/clockgrove/pendulum/releases/tag/v1.4.20) · 2026-12-26

- Each open Objective PR shows where it stands in one status label: green while a stage works on it (`pendulum:building`, `pendulum:fixing`, `pendulum:reviewing`), yellow while it waits, orange when a person is needed. `pendulum:active` lists what is being worked on now (#1709).

### [1.4.19](https://github.com/clockgrove/pendulum/releases/tag/v1.4.19) · 2026-12-26

- A higher-priority Objective starts before a rebase of a lower one when there is room for only one start.
- An Objective stopped in review goes back to its review when resumed, instead of through another work stage. A work stage still starts when its PR conflicts, has open review threads or a failing required check, or when the issue changed since the stop (#1706).

### [1.4.18](https://github.com/clockgrove/pendulum/releases/tag/v1.4.18) · 2026-12-26

- **Claude Opus reviews at `xhigh`.** A repository or label that picks Opus as the reviewer no longer gets Claude Code's default effort. `reviewer_effort` still overrides it (#1700).

### [1.4.17](https://github.com/clockgrove/pendulum/releases/tag/v1.4.17) · 2026-12-26

- **Open pull requests go first.** Among Objectives of the same priority, one that already has an open pull request now starts before new work, the older pull request first. One that was stopped and resumed no longer waits behind new builds (#1696).
- **Proof that needs a run after the merge** is a task of its own: `pendulum-file` keeps it out of an Objective's acceptance list, so no Objective closes with such an entry open or waits as a draft for it (#1695).

### [1.4.16](https://github.com/clockgrove/pendulum/releases/tag/v1.4.16) · 2026-12-25

A review that GitHub refused to label is no longer lost, and running stages ask far less of GitHub's hourly limit.

##### Fixed
- **A pull request whose review label came from Pendulum's own App is reviewed** ([#1683](https://github.com/clockgrove/pendulum/issues/1683)). A local loop didn't trust that label and passed the review by. It also asks again for a review that was dropped.
- **A running stage's watch costs nothing of the core limit** ([#1688](https://github.com/clockgrove/pendulum/issues/1688)). Each stage read its issue and blockers every minute, and GitHub charged most of those reads though nothing had changed. One query now answers both, and a stop is noticed as soon as before.

##### Docs
- How several loops on one machine share its processor equally ([#1691](https://github.com/clockgrove/pendulum/issues/1691)).

### [1.4.15](https://github.com/clockgrove/pendulum/releases/tag/v1.4.15) · 2026-12-25

A local loop that shares its machine with others starts the work it has room for, and asks GitHub for far less.

##### Fixed
- **Queued Objectives no longer wait while the machine has room** ([#1685](https://github.com/clockgrove/pendulum/issues/1685)). A loop judged its room by a reading from the start of its pass, minutes old by the time it started work. A start by another loop in between made every start fail. The room is now read when a slot is taken.
- **The loop names what it holds and why** ([#1685](https://github.com/clockgrove/pendulum/issues/1685)). It said "nothing ready" when it had work it could not start. The line now lists each Queued Objective it held, with the reason.
- **A push to one branch no longer makes the loop read every pull request again** ([#1681](https://github.com/clockgrove/pendulum/issues/1681)). One query says which pull requests changed, and only those are read.
- **A pull request that waits for its rebase costs nothing** ([#1681](https://github.com/clockgrove/pendulum/issues/1681)). The loop posted and deleted a comment for it on every pass.

### [1.4.14](https://github.com/clockgrove/pendulum/releases/tag/v1.4.14) · 2026-12-25

A local loop needs far fewer GitHub requests, and Pendulum says when nothing will start an Objective.

##### Fixed
- **Blockers are read in one query for all Objectives** ([#1681](https://github.com/clockgrove/pendulum/issues/1681)). A loop read them one Objective at a time on every pass. With 66 blocked Objectives that was over a third of an account's hourly GitHub requests; it is now two points a pass of the separate GraphQL quota.
- **A started local Objective that no loop serves is named** ([#1677](https://github.com/clockgrove/pendulum/issues/1677)). `pendulum start`, `status` and `doctor` say that no serve for the repository runs on this machine, with the command that starts one.
- **Filing a draft says that nothing starts it** ([#1678](https://github.com/clockgrove/pendulum/issues/1678)), and gives the command that does.

### [1.4.13](https://github.com/clockgrove/pendulum/releases/tag/v1.4.13) · 2026-12-24

Smaller Objectives, fewer files that every branch edits, and no finished rebase lost to a changed workflow file.

##### Added
- **A size check before an Objective is filed** ([#1674](https://github.com/clockgrove/pendulum/issues/1674)). The pendulum-file skill has the agent test each draft: what someone would use alone is its own Objective, and "works in every …" names its places. `pendulum file-issue` prints the same check.
- **A skill for shared files, `pendulum-shared-files`** ([#1669](https://github.com/clockgrove/pendulum/issues/1669), [#1670](https://github.com/clockgrove/pendulum/issues/1670)). It spots a file that parallel branches would all edit, and names the layout that avoids it.

##### Fixed
- **A finished rebase reaches its pull request when main changed a workflow file** ([#1667](https://github.com/clockgrove/pendulum/issues/1667)). GitHub refused the branch for its older workflow file. Pendulum now takes main up to that change first, where it merges cleanly.
- **Answers to review comments name commits that are on GitHub** ([#1673](https://github.com/clockgrove/pendulum/issues/1673)), also when someone pushed to the branch during the stage.
- **A rebase's record no longer says that nothing else was written** ([#1672](https://github.com/clockgrove/pendulum/issues/1672)).

### [1.4.12](https://github.com/clockgrove/pendulum/releases/tag/v1.4.12) · 2026-12-24

Reviews no longer wait on a commit that has been replaced.

##### Fixed
- **A review stops waiting for checks once another push replaced the commit** ([#1663](https://github.com/clockgrove/pendulum/issues/1663)). The checks on a replaced commit may never report, and the review held its slot for an hour or more. It now ends at once and runs again on the new head.
- **A finished PR keeps its place in a waiting rebase when GitHub updates its branch** ([#1661](https://github.com/clockgrove/pendulum/issues/1661)). Where branches must be up to date and there is no merge queue, an earlier PR could rebase just before a finished one merged, and then need a second rebase.

### [1.4.11](https://github.com/clockgrove/pendulum/releases/tag/v1.4.11) · 2026-12-24

Finished pull requests merge sooner, and background work no longer holds new stages.

##### Fixed
- **A finished PR merges past one that can't merge yet** ([#1657](https://github.com/clockgrove/pendulum/issues/1657)). It waits only for a conflicting PR ahead that can merge now, never one that is red, in review, being fixed or rebased. A PR overtaken before it finished keeps its place, and that rebase doesn't count toward `rebase_limit`. `pendulum status` no longer shows a wait that is already over. A merge-order note can carry a new hidden `finished` record.
- **Low-priority work counts as free CPU** ([#1658](https://github.com/clockgrove/pendulum/issues/1658)). Background jobs run with `nice` give way to a stage, so they no longer hold its start.

### [1.4.10](https://github.com/clockgrove/pendulum/releases/tag/v1.4.10) · 2026-12-24

Local mode uses more of the machine: CPU holds new stages only when the threads are nearly all busy.

##### Fixed
- **Starts are no longer held while CPU threads sit idle** ([#1653](https://github.com/clockgrove/pendulum/issues/1653)). A stage now waits for CPU only when fewer threads are idle than the square root of those busy, about 20 busy of 24. Before, CPU pressure could hold every start with half the machine free. The `cpu_psi` and `load` limits in `machine.json` are gone; the memory limits stay. macOS follows the same rule and the same pace of one start per CPU reading.

### [1.4.9](https://github.com/clockgrove/pendulum/releases/tag/v1.4.9) · 2026-12-24

A finished part no longer Blocks over reworded plan items, and work that others wait for starts sooner.

##### Fixed
- **A merged plan item stays as delivered** ([#1649](https://github.com/clockgrove/pendulum/issues/1649)). When a later part's plan reworded, dropped or left out an item an earlier PR had delivered, the finished work stage Blocked. Pendulum now keeps the recorded item and goes on. Work still to do on such an item goes under a new id, and the worker is asked for one.
- **Work that others wait for starts at their priority** ([#1651](https://github.com/clockgrove/pendulum/issues/1651)). A P2 that P1 Objectives waited for, as a blocker or in the merge order, could be passed over by every other P1 while they could not move.

### [1.4.8](https://github.com/clockgrove/pendulum/releases/tag/v1.4.8) · 2026-12-24

Pendulum's Claude defaults are now Opus 5.6 and Sonnet 5.6, and repositories follow them.

##### Changed
- **Newer Claude defaults** ([#1646](https://github.com/clockgrove/pendulum/issues/1646)): Opus 5.6 for the worker and the rerun of a missed review, Sonnet 5.6 for sub-agents. The reviewer stays Fable 5.2.

##### Fixed
- **Setup no longer holds a repository on the models of the day it ran** ([#1646](https://github.com/clockgrove/pendulum/issues/1646)). It writes a worker or sub-agent model only when the owner gave one; an empty line follows Pendulum's default.

### [1.4.7](https://github.com/clockgrove/pendulum/releases/tag/v1.4.7) · 2026-12-23

A PR that conflicts before its first review keeps its place in the merge order.

##### Fixed
- **A PR takes its place in the merge order when it is first handed to review** ([#1642](https://github.com/clockgrove/pendulum/issues/1642)). The place came from its first posted review, so a PR that conflicted before one had no place, and every PR reviewed later went ahead of it.
- **"Sending it back to the worker to rebase" is posted as the rebase starts** ([#1642](https://github.com/clockgrove/pendulum/issues/1642)). It was posted when the rebase was decided, even with no free slot to start it.

##### Added
- **Hidden record `waited`** on the merge-order note: which PR a rebase waited for.

### [1.4.6](https://github.com/clockgrove/pendulum/releases/tag/v1.4.6) · 2026-12-23

A PR whose merge conflict someone else clears now gets the review it is owed.

##### Fixed
- **The review restarts when anyone clears a PR's conflict** ([#1637](https://github.com/clockgrove/pendulum/issues/1637)). A review that ended on a conflict only ran again after Pendulum's own rebase. When a person cleared the conflict, the PR waited with nothing in the log until its Objective was resumed.

### [1.4.5](https://github.com/clockgrove/pendulum/releases/tag/v1.4.5) · 2026-12-23

Issues filed with Pendulum no longer point at documents their readers can't open.

##### Fixed
- **No links readers can't open in filed issues** ([#1634](https://github.com/clockgrove/pendulum/issues/1634)). The `pendulum-file` skill now writes a private document's decisions into the issue instead of linking it, so the worker and every reader see them.

### [1.4.4](https://github.com/clockgrove/pendulum/releases/tag/v1.4.4) · 2026-12-23

A finished PR no longer waits for one whose own rebase is still waiting.

##### Fixed
- **A waiting rebase no longer holds up finished PRs** ([#1631](https://github.com/clockgrove/pendulum/issues/1631)). A PR ready to merge waited for an earlier one that conflicted with it, even while that one's rebase was itself waiting for a third PR. It now merges first, and the earlier PR takes the change in with the rebase it owes. A rebase that is about to start or running still holds later PRs that conflict with it, and waits for conflicting PRs already in the merge queue.

### [1.4.3](https://github.com/clockgrove/pendulum/releases/tag/v1.4.3) · 2026-12-23

A PR's rebase no longer waits behind every review on a busy machine.

##### Fixed
- **A rebase that found no start goes before waiting reviews** ([#1628](https://github.com/clockgrove/pendulum/issues/1628)). While a machine started one stage at a time, a local loop gave each start to a review, so a PR sent back for its rebase never started, nor did the PRs waiting for it. A rebase that others wait for now goes first, and a PR that conflicts with its base takes no review start.

### [1.4.2](https://github.com/clockgrove/pendulum/releases/tag/v1.4.2) · 2026-12-23

Local loops start work steadily on a half-idle machine, and local Codex stages reach the gateway relay again.

##### Fixed
- **One heavy stage no longer holds every new start** ([#1623](https://github.com/clockgrove/pendulum/issues/1623)). A local loop sized each start by the heaviest stage running, so ready work waited while most of the CPU was idle. Now one stage starts per CPU reading, about every one to two minutes across a machine's loops, and only real pressure holds starts.
- **A local Codex stage with pinned tools can make paid calls through the gateway relay** ([#1624](https://github.com/clockgrove/pendulum/issues/1624)). Its commands' PATH left out the relay, so each call was refused. The start check now uses the same PATH, so it can catch this before a run.

### [1.4.1](https://github.com/clockgrove/pendulum/releases/tag/v1.4.1) · 2026-12-23

A job with its own CPU limit no longer stops local loops from starting work.

##### Fixed
- **A job held back by its own CPU quota no longer makes the whole machine look full** ([#1620](https://github.com/clockgrove/pendulum/issues/1620)). Linux counts that job's waiting as pressure on the machine, so every local loop held new stages while most of the CPU was idle. While such a job explains the pressure, the load per thread decides instead, and the log and `pendulum doctor` name the job.

### [1.4.0](https://github.com/clockgrove/pendulum/releases/tag/v1.4.0) · 2026-12-23

Conflicts are judged once, as a whole, workers get shorter instructions, and the release check now starts every harness for real.

##### Changed: merge conflicts
- **One review of the whole merge replaces the hunk-by-hunk check** ([#1595](https://github.com/clockgrove/pendulum/issues/1595)). The conflict pass may change any file the merge needs. Before the push Pendulum checks only exact facts: both sides are in the merge, no conflict marker is left, and nothing protected or secret is in it. The repository's checks then run, and the review reads the resolution as a whole. A lost change is an ordinary finding the worker fixes. On 105 past merges that review raised all 23 known losses in 68 of 69 runs. **What it can miss:** a single changed value inside a block both sides rewrote, where no test covers it.
- **A correctly renumbered or moved file goes through** ([#1591](https://github.com/clockgrove/pendulum/issues/1591)), and an answered conflict Question is not asked again ([#1608](https://github.com/clockgrove/pendulum/issues/1608)).
- **`pendulum accept-merge` keeps its name and exits, but no merge is kept any more.** An Objective an older version Blocked with a kept merge resumes with `pendulum resume` and merges again.

##### Changed: the worker
- **Its instructions state goals and reasons instead of steps** ([#1555](https://github.com/clockgrove/pendulum/issues/1555)), about a quarter shorter. The worker may write code itself, and delegates when that keeps its context small or runs independent work side by side.

##### Fixed
- **The broken-install check runs on GitHub's runners** ([#1601](https://github.com/clockgrove/pendulum/issues/1601)). It never had. An install left incomplete gets one clean reinstall, and Blocks as setup if it is still incomplete.
- **One refused write no longer stops the queue for every Objective** ([#1603](https://github.com/clockgrove/pendulum/issues/1603)), a Block keeps its real cause, and a draft or ready mark is sent again when GitHub fails for a moment.
- **A restart GitHub refuses is told once and changes nothing else** ([#1606](https://github.com/clockgrove/pendulum/issues/1606)), and a Question whose notice was refused is posted by a later tick.
- **`pendulum status` and `wait` say when a pull request's review label was taken off,** with the command that puts it back.
- **The broken-install check also reads Yarn 2+ and Bun installs.**
- **Copilot stages are told of nested `AGENTS.md` files** ([#1609](https://github.com/clockgrove/pendulum/issues/1609)), as Claude Code and Codex are.

##### For maintainers of Pendulum
- **Two release check scenarios** ([#1602](https://github.com/clockgrove/pendulum/issues/1602)): one starts Claude Code, Codex and Copilot in their real sandbox and asserts what reached them; one makes GitHub fail at a bad moment.

## 1.3

### [1.3.1](https://github.com/clockgrove/pendulum/releases/tag/v1.3.1) · 2026-12-22

Issues filed in a repository that uses Pendulum are tracked by default.

##### Changed
- **`pendulum file-issue` files a draft Objective** ([#1597](https://github.com/clockgrove/pendulum/issues/1597)) when the repository has Pendulum's workflow. The draft starts nothing until `pendulum start`. Add `--untracked` for a plain issue. Repositories without Pendulum are unchanged.
- **The `pendulum-file` skill** files bugs and tasks as draft Objectives too. Only a trivial fix, or work the repository keeps out of Pendulum, is filed untracked.

### [1.3.0](https://github.com/clockgrove/pendulum/releases/tag/v1.3.0) · 2026-12-22

Fewer stops that wait for a person, one command to start an Objective, and user-facing skills that trigger on the words people type.

##### Added
- **`pendulum start <issue>`** ([#1573](https://github.com/clockgrove/pendulum/issues/1573)). Starts a drafted Objective in one command: it checks who wrote and edited the issue, says what the Objective waits on, and refuses with nothing written when it can't start. `--check` only looks.
- **A `pendulum-resume` skill** ([#1572](https://github.com/clockgrove/pendulum/issues/1572)). Resume, retry, answer a Question or accept a kept merge. Every user-facing skill now says what it does, when to use it and which neighbour to use instead.

##### Changed: merge conflicts
- **A conflict pass can add, move and rename files** ([#1576](https://github.com/clockgrove/pendulum/issues/1576)), so a file both sides added at one path can move to a new one. The check on the result is strict, and **a correct renumbered file can still stop the Objective** ([#1591](https://github.com/clockgrove/pendulum/issues/1591)): nothing wrong is merged, and `pendulum accept-merge` shows what it doubted. A whole-merge review to replace that check is being tested ([#1595](https://github.com/clockgrove/pendulum/issues/1595)).
- **Two different files are never quietly made into one** ([#1583](https://github.com/clockgrove/pendulum/issues/1583)). A combined file is judged as a whole, and stands only on a sure answer.
- **A value both sides set differently is settled in the conflict pass** ([#1571](https://github.com/clockgrove/pendulum/issues/1571)) and listed in the pull request under Assumptions, instead of asking a person.
- **A resolved conflict no longer brings the whole pull request back for review** ([#1588](https://github.com/clockgrove/pendulum/issues/1588)). Only the resolved files get one more review, and it doesn't count toward a Block.

##### Fixed
- **A merged Objective is never Blocked** ([#1592](https://github.com/clockgrove/pendulum/issues/1592)). When GitHub refuses a write after the merge, Pendulum finishes it on a later tick. A Block whose notice was refused is also told later.
- **The agent on a runner gets every hand-off directory** ([#1593](https://github.com/clockgrove/pendulum/issues/1593)): CI logs, handed-over protected files and on-request LFS files had no path there.
- **Pendulum waits out GitHub's limit on new content** ([#1585](https://github.com/clockgrove/pendulum/issues/1585)), once for the whole account, instead of pausing the stage and paying for its passes again.
- **A hand-over's `uses:` references are looked up first** ([#1580](https://github.com/clockgrove/pendulum/issues/1580)), so it can't pin an action commit that doesn't exist.
- **Later review rounds are told which findings are settled** ([#1578](https://github.com/clockgrove/pendulum/issues/1578)).

## 1.2

### [1.2.3](https://github.com/clockgrove/pendulum/releases/tag/v1.2.3) · 2026-12-21

Objectives waiting on one that just closed start at once again.

##### Fixed
- **The tidy after an Objective closes no longer fails** ([#1566](https://github.com/clockgrove/pendulum/issues/1566)). Since v1.1.3, the tick that finished a closed Objective ended its tidies with an error and retried them later. It also never reported the close, so the next Objective waited for the usual interval instead of starting at once.

##### Changed
- **Copyright** ([#1568](https://github.com/clockgrove/pendulum/issues/1568)). The license names its holder, Kirk Marple. The license is still MIT.

### [1.2.2](https://github.com/clockgrove/pendulum/releases/tag/v1.2.2) · 2026-12-21

Pendulum now checks that a new acceptance test fails without the change, uses the review and run guidance a repository already has, and can turn repeated review findings into checks.

##### Added
- **Acceptance tests are run without the change** ([#1556](https://github.com/clockgrove/pendulum/issues/1556)). A plan can name the test that proves an acceptance entry. Beside the reviewer, Pendulum runs that test on the starting commit with only the PR's test files added. A new test that already passes there becomes a review finding, which the worker fixes or answers in the usual round. One line in the review says how each test ended, including any that could not run or settle. The review never waits for it. It runs in local mode only: on GitHub's runners and in cloud sandboxes, a test would share the reviewer's user account, so the review says it was not run.
- **`REVIEW.md`** ([#1558](https://github.com/clockgrove/pendulum/issues/1558)). The reviewer reads a repository's root `REVIEW.md` with its other rule files, from the default branch. It can add rules and priorities. It cannot loosen an acceptance entry or a Pendulum review rule.
- **A repository's own skill for running the project** ([#1558](https://github.com/clockgrove/pendulum/issues/1558)). The worker follows it when proving the acceptance entries it covers, and names the result in the PR.
- **`pendulum report --findings`** ([#1557](https://github.com/clockgrove/pendulum/issues/1557)). It lists every review finding of the merged Objectives in scope, with its link, outcome and answer. The report skill can then have a model group them by cause and propose one lint rule, test or review instruction for each cause found in at least two PRs. It only proposes.

### [1.2.1](https://github.com/clockgrove/pendulum/releases/tag/v1.2.1) · 2026-12-21

From a phone you can now see what a waiting Objective waits on, and every time Pendulum writes is to the second.

##### Added
- **A waiting Objective names its blockers** ([#1550](https://github.com/clockgrove/pendulum/issues/1550)). It carries one `pendulum:after:<N>` label per open blocker, so the issue list (which the GitHub mobile app shows with labels only) says what it waits on. One comment on the issue lists each blocker's title and state, and is updated in place as they clear. A label comes off when its blocker closes, an Objective that is stopped or closed loses its labels, and a label nothing carries is deleted.
- **A changelog** ([#1551](https://github.com/clockgrove/pendulum/issues/1551)). `CHANGELOG.md` lists every release since 1.0.0, one section per minor version.

##### Changed
- **Times to the second** ([#1548](https://github.com/clockgrove/pendulum/issues/1548)). Progress logs, finish cards and hold, outage and queue notes write times as "8:11:05 PM PST".

### [1.2.0](https://github.com/clockgrove/pendulum/releases/tag/v1.2.0) · 2026-12-21

Codex stages start in about the time raw Codex does, and every stage sandbox hides more of the developer's machine.

- **A Codex stage starts in seconds, not minutes** ([#1524](https://github.com/clockgrove/pendulum/issues/1524)). Codex now runs its commands and file tools in a separate executor process, sandboxed so that Codex's login and the developer's Codex history don't exist there. Codex's own profile then denies no reads, so it stops starting a helper process for every file it reads. A 20-skill repository's first turn went from 81–94 s to about 2 s. Where the executor can't start, the stage keeps the old profile, logs why, and `pendulum doctor --probe` warns `codex start`.
- **Stage sandboxes hide Windows drives and the harness's own config** ([#1534](https://github.com/clockgrove/pendulum/issues/1534)). On WSL, no stage sandbox reads a Windows drive mount except the paths a stage is given. A Claude Code stage can't read the developer's plugin, skill, agent, command or rules folders.
- **Nested `CLAUDE.md` files reach Claude Code stages** ([#1536](https://github.com/clockgrove/pendulum/issues/1536)). A rule lists each nested `CLAUDE.md` the repository tracks, so the worker reads it before working in that folder, on a local stage or a runner.
- **Codex stages load only the repository's skills** ([#1539](https://github.com/clockgrove/pendulum/pull/1539)). A local Codex stage loads the repository's skills and Codex's built-in ones, never the developer's installed plugins or personal skills, as Claude Code stages already did. A skill a stage needs belongs in the repository.
- **Each Objective keeps its own Codex sessions** ([#1540](https://github.com/clockgrove/pendulum/issues/1540)). A stage's Codex sessions go to the Objective's own folder, not the developer's `~/.codex/sessions`, so they no longer show in the developer's Codex history. The outer sandbox starts in about 0.5 s instead of 5 s, and a later stage resumes an earlier stage's session.
- **The repository's `AGENTS.md` reaches Codex stages** ([#1542](https://github.com/clockgrove/pendulum/issues/1542)). Codex skips project instructions in a clone it doesn't trust, and Pendulum never trusts one, since trust would also load project config and hooks. Pendulum now gives a Codex stage the root `AGENTS.md` text, up to Codex's own 32 KiB bound, and names each nested one, on a local stage or a runner.

Also in this release, from the Beach run's post-mortem and its time budget (tagged as v1.1.3, which adopters skipped):

- **A conflict pass keeps the other side's overlapping changes while it restores a lost one** ([#1520](https://github.com/clockgrove/pendulum/issues/1520)). The one corrective pass is now told which of the other side's hunks meet the hunk it restores, and keeps their effect. Before, restoring one hunk could overwrite a neighbouring change the check had already judged kept, and the Objective Blocked on a few lines. Hunks the check settled as moot or superseded are never brought back.
- **Every dollar keeps its billing kind** ([#1521](https://github.com/clockgrove/pendulum/issues/1521)). Folded decision calls of mixed billing keep each call's dollars under its own kind, in the spend line, the ledger and `pendulum report`. Before, one call of unknown billing turned a whole stage's spend into "billing not recorded".
- **A waiting progress card says what it waits for** ([#1518](https://github.com/clockgrove/pendulum/issues/1518)). A stage waiting on its required checks says Pendulum goes on by itself, and why. A wait on two account labels says to remove one. Neither says "an outside review" any more.

Speed, from the Beach run's time budget:

- **A stage starts one tick after what it waited for** ([#1526](https://github.com/clockgrove/pendulum/issues/1526)). When a tick merges a PR, first tidies a closed Objective, or puts a review label back, serve runs the next tick at once instead of after its pause. A tick cut short by GitHub's rate limit or a failed read still waits.
- **The re-check of answers runs beside the CI wait** ([#1525](https://github.com/clockgrove/pendulum/issues/1525)). With `review_validation: checks`, the review stage judges the worker's answers while the required checks run on the answered head, and posts verdicts only once they end. The answers are judged again if the head changed or the checks went red.
- **A second review runs in the same stage** ([#1527](https://github.com/clockgrove/pendulum/issues/1527)). When the answer gate asks for a second review and the stage has the time and dollars a review pass took, the stage runs it itself instead of handing it to a new stage. `pendulum report` still counts each pass as a review round.
- **Doctor warns when PR CI runs the full suite** ([#1528](https://github.com/clockgrove/pendulum/issues/1528)). With a merge queue, a CI workflow that runs alike on pull requests and in the queue, with no `if:`, gets a `ci split` warning. INSTALL.md says how to keep the fast checks on pull requests and the full suite in the queue.


## 1.1

### [1.1.3](https://github.com/clockgrove/pendulum/releases/tag/v1.1.3) · 2026-12-21

Fixes from the Beach run post-mortem and a misleading progress card.

- **A conflict pass keeps the other side's overlapping changes while it restores a lost one** ([#1520](https://github.com/clockgrove/pendulum/issues/1520)). The one corrective pass is now told which of the other side's hunks meet the hunk it restores, and keeps their effect. Before, restoring one hunk could overwrite a neighbouring change the check had already judged kept, and the Objective Blocked on a few lines. Hunks the check settled as moot or superseded are never brought back.
- **Every dollar keeps its billing kind** ([#1521](https://github.com/clockgrove/pendulum/issues/1521)). Folded decision calls of mixed billing keep each call's dollars under its own kind, in the spend line, the ledger and `pendulum report`. Before, one call of unknown billing turned a whole stage's spend into "billing not recorded".
- **A waiting progress card says what it waits for** ([#1518](https://github.com/clockgrove/pendulum/issues/1518)). A stage waiting on its required checks says Pendulum goes on by itself, and why. A wait on two account labels says to remove one. Neither says "an outside review" any more.

Speed, from the Beach run's time budget:

- **A stage starts one tick after what it waited for** ([#1526](https://github.com/clockgrove/pendulum/issues/1526)). When a tick merges a PR, first tidies a closed Objective, or puts a review label back, serve runs the next tick at once instead of after its pause. A tick cut short by GitHub's rate limit or a failed read still waits.
- **The re-check of answers runs beside the CI wait** ([#1525](https://github.com/clockgrove/pendulum/issues/1525)). With `review_validation: checks`, the review stage judges the worker's answers while the required checks run on the answered head, and posts verdicts only once they end. The answers are judged again if the head changed or the checks went red.
- **A second review runs in the same stage** ([#1527](https://github.com/clockgrove/pendulum/issues/1527)). When the answer gate asks for a second review and the stage has the time and dollars a review pass took, the stage runs it itself instead of handing it to a new stage. `pendulum report` still counts each pass as a review round.
- **Doctor warns when PR CI runs the full suite** ([#1528](https://github.com/clockgrove/pendulum/issues/1528)). With a merge queue, a CI workflow that runs alike on pull requests and in the queue, with no `if:`, gets a `ci split` warning. INSTALL.md says how to keep the fast checks on pull requests and the full suite in the queue.


### [1.1.2](https://github.com/clockgrove/pendulum/releases/tag/v1.1.2) · 2026-12-20

#### Fixed

- **The base probe no longer reruns a run started by hand or on a schedule (#1515).** To tell whether a red job also fails on the default branch, Pendulum reruns that job on the branch's head. It now picks, waits for and reads only the head's runs from a push or the merge queue. Before, it could rerun a dispatched run that something else depended on: here a Quality run whose evidence a deploy reads, which the rerun's second artifact made ambiguous.


### [1.1.1](https://github.com/clockgrove/pendulum/releases/tag/v1.1.1) · 2026-12-20

#### Fixed

- **The conflict check no longer restores the same hunk until the dollar cap (#1510).** After a conflict pass, Pendulum puts back lines the merge dropped and checks again. Each hunk is now restored at most once: one the check flags again after its restore goes to the corrective pass or a Block. Before, a restore that kept adding a copy of a block, with a check that kept judging it lost, ran until the dollar cap.


### [1.1.0](https://github.com/clockgrove/pendulum/releases/tag/v1.1.0) · 2026-12-20

Pendulum 1.1.0. These are fixes and additions from the first night of running new repositories on 1.0. Upgrade by pinning this tag, then re-render your workflow: `pendulum doctor` names the step. The new `cross-wake` job and `pendulum-wake` trigger arrive only with the re-render.

#### Added

- **An Objective waiting on an issue in another repository wakes when that issue closes (#1502).**
  - Before, it waited for its own repository's scheduled tick, which GitHub can delay by hours.
  - How it works: every route's workflow gains a `cross-wake` job on `issues: closed`. It runs only when the closed issue blocks something, uses no model, and sends a `pendulum-wake` dispatch to each repository with a blocked Objective. GitHub's dependency graph decides which repositories; Pendulum names none.
  - It needs the repository's App secrets (`PENDULUM_APP_ID`, `PENDULUM_APP_PRIVATE_KEY`) and the same App installed on the target. On the local route, doctor's new `wake secrets` row checks the secrets.
- **The plan names the outside hosts the work needs, on a `Needs-Host:` line (#1500).** A host the stage's sandbox doesn't allow ends the plan as a Question before any build. The Question names the host and the exact `pendulum:host:` label or setting that would allow it.

#### Fixed

- **`pendulum wait` missed Blocks and Questions from a conflict pass (#1497).** A conflict pass runs the worker under the review or start lease, so its Block read as In review or Running and was never told. A Block or Question record now counts whichever stage wrote it.
- **The conflict pass no longer Blocks on lockfiles or on a value clash in a map (#1498).**
  - A conflicted lockfile that `install: auto` resolves (pnpm, npm, Cargo, uv) is regenerated by a lockfile-only install on the merged manifests. No model pass runs when the lockfile is the only conflict.
  - When both sides only add entries, the pass keeps both. When the same key gets two values, the stage ends as a Question naming both values, and the answer carries into the next pass and its checks.
- **A resume after an install Block picks up an install fix from the default branch (#1499).** When Pendulum's merge of the default branch conflicts, a failed install on the branch's own tree now waits for the merge and runs again on it, instead of Blocking first.


## 1.0

### [1.0.0](https://github.com/clockgrove/pendulum/releases/tag/v1.0.0) · 2026-12-20

Pendulum 1.0.0, the first stable release. Install from npm (`npm i -g @clockgrove/pendulum`) or your agent's plugin marketplace, and pin this tag in `.github/workflows/pendulum.yml`.

#### What 1.0 means

- **Semantic versioning.** Within 1.x, any name [docs/SURFACE.md](https://github.com/clockgrove/pendulum/blob/v1.0.0/docs/SURFACE.md) lists (labels, workflow inputs and settings, variables, secrets, CLI commands, markers, JSON schema fields, App permissions) is only added, never renamed or removed; a change that would break one waits for 2.0. Fixes ship as patch releases (1.x.y), additions as minor releases (1.x.0).
- **Exact pins.** Your workflow pins one release tag; tags never move, and Pendulum changes only when you upgrade. The agent CLI follows `harness_version` (by default its newest release at least `harness_min_age_days` old); pin it to hold it too.
- **Security fixes** go to the latest 1.x release ([SECURITY.md](https://github.com/clockgrove/pendulum/blob/v1.0.0/SECURITY.md)).
- **On npm,** a stable release is `latest`.

#### Changed since 1.0.0-rc.7

- **A merged pull request from a fork no longer starts the dispatch job** (which gets no secrets there and failed red); the 10-minute backstop picks that merge up. Re-render your workflow on upgrade to take it (`pendulum doctor` names the step).
- **README for 1.0 (#1494):** every claim checked against the code, and a Versions and support section; the release badge shows the latest stable release.
- **Skill references link the v1.0.0 docs.**

