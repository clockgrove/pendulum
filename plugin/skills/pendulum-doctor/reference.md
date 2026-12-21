# Flags and settings

Without the App's installation token, doctor checks the secrets by name and reads GitHub with the user's `gh` login; inside a job, it FAILs `app token` ("no installation token") and checks nothing else on GitHub. `--run-setup` runs `setup`, not only finds it. `--local` adds local mode's checks (a Postgres repository needs `PENDULUM_LOCAL_DB=1` there). Off Actions the settings (harness, models, credential) are the workflow's env block: without `--checkout`, the default branch's copy on GitHub (unreadable, a warning names the harness assumed); with it, that checkout's (`--local`: its default branch's). Repository `PENDULUM_*` variables go over it (`--local`: read with the local token), and this shell's win; `settings` names each layer. Unknown flags exit 64.

## Merge queue

Off while required checks gate merges is a warning: concurrent Objectives are then not re-tested on the integrated head, and GitHub offers no queue on a repository a user owns.

With the queue on, `ci split` warns on a CI workflow on `pull_request` and `merge_group` that nothing splits by event: no paths filter on `pull_request`, no `if:` on any job or step, no reusable workflow, no expression in a job's `runs-on` or `strategy.matrix`. Each pull request then runs what the queue runs. Fix: on `pull_request` the fast checks a change touches, on `merge_group` the full suite (an `if:` on `github.event_name` on the heavy job, or separate workflows), and `validation` set to what a worker runs before it pushes.
