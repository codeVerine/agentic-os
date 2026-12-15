# Security: host execution through git

This document records how a worktree session keeps an agent's git changes from running code on your Mac, what
that protection does not cover, and what is deliberately left for later. The threat it is about is a **turned
agent**: one that was prompt-injected through an issue, a web page, a dependency README or tool output, and
runs with full autonomy inside the container. The container is the boundary. Behind it on your Mac are your SSH
keys, `~/AgenticOS/secrets` (every agent login and the GitHub App key, which can mint tokens for every
repository the App is installed on) and your other repositories. A malicious repository you chose to work in is
out of scope: installing its dependencies is your trust decision, with or without aos.

## Contents

- [Summary](#summary)
- [How a worktree session is isolated](#how-a-worktree-session-is-isolated)
- [What the container can and cannot write](#what-the-container-can-and-cannot-write)
- [Hooks and hook managers](#hooks-and-hook-managers)
- [Other protections](#other-protections)
- [What still runs on the Mac](#what-still-runs-on-the-mac)
- [Deferred work](#deferred-work)
- [`--here` is unprotected](#--here-is-unprotected)
- [Not supported](#not-supported)
- [Why not read-only overlays](#why-not-read-only-overlays)
- [Verification](#verification)

## Summary

In worktree mode (`aos <agent>`, the default), what an agent writes into git metadata never reaches your
repository's `.git`:

| Channel | Before | Now |
|---|---|---|
| `.git/config` keys (fsmonitor, filter and merge drivers, `sshCommand`, `uploadpack`, `include.path`) | Writable from the container; ran on your next `git status`, including your editor's | The session has its own config. The repository's is not mounted writable |
| `.git/hooks/*` | Writable; ran on your next commit | The session has its own hooks directory |
| `.git/commondir`, `worktrees/<id>/*` | Writable; redirected your main checkout's git to an agent-made directory | Not mounted writable |
| Branch refs | Writable; moving `feature` to a commit with a changed in-tree hook ran it on your `git checkout feature` | The session has its own refs. The branch comes back by import (below) |
| Objects | Writable; an agent could delete or corrupt history | Read-only |
| `remote.origin.url` retarget (token for another repository) | Next launch minted a GitHub token for whatever origin named | Container cannot write the repository's config, and the repository is pinned at first launch |
| Ignored files in a reused pool slot (`.husky/_` stubs, `node_modules/.bin`) | Carried to whoever leased the slot next, on the Mac | aos has its own treehouse pool, so only agent containers lease those slots |

What is closed is every channel that **never shows up in a diff**. Files that are tracked in the session
branch (`.husky/pre-commit`, `.githooks/*`, `lefthook.yml`, `.pre-commit-config.yaml`, `package.json` scripts)
are part of the branch's normal diff and are covered by your own review before you merge. See [Deferred
work](#deferred-work) for the grouped review that would make them prominent.

## How a worktree session is isolated

```
Mac                                                  Container (aos session)
---                                                  -----------------------
<repo>/.git            approved config/hooks/refs    mounted read-only at /mnt/aos-host-git (the `host` remote)
<repo>/.git/objects    <------ read-only ---------   mounted read-only at its host path (alternates target)
<slot>/                treehouse worktree folder     /home/agent/projects/<name>          read-write
<slot>/.git (file)     gitdir: <repo>/.git/...       /home/agent/projects/<name>/.git     read-only file:
                                                         "gitdir: <session git dir>"
~/AgenticOS/state/gitdirs/<project>/<id>.git         the session git dir, read-write: its own config,
                                                     hooks, info, refs and index; objects/info/alternates
                                                     names the repository's objects
<per-launch empty repo>                              /home/agent/workspace (Sandcastle's own mount)
```

- **The folder stays where treehouse put it, in aos's own pool.** On the Mac its `.git` file still points at
  your repository, so your git, your editor and treehouse see the approved setup and nothing else.
- **The session git directory is made by the host, before any container sees it.** It starts as a copy of your
  approved config, the non-sample files of `hooks/` and `info/`, remote-tracking refs and tags. The session
  branch starts at the commit aos created it from, and the index is `read-tree HEAD` (no filters run).
- **Sandcastle is given an empty per-launch repository as its working directory.** Sandcastle mounts its `cwd`
  and that directory's `.git` read-write and runs its own host git there, so it must never be a project's
  checkout. aos mounts the project folder and the session git dir itself.
- **The branch comes back by import.** About a second after each agent commit, and again when the session
  ends, a throwaway container with no network and the session git dir mounted read-only writes a git bundle.
  The host fetches the bundle with `transfer.fsckObjects=true` and moves the session branch. Host git never
  opens the agent-written session git dir, so a config or hook planted there has nothing to run on.
  If the import cannot run (Docker is down, the machine slept), the commits stay in the session git dir
  and `aos worktree list`, `merge` and `rm` import them.
- **Ownership rule.** The repository's branch is replaced only while it is still at the tip imported last,
  so a rewritten session history imports, and commits you made on the branch from the Mac are never
  discarded. When you moved the branch and the session no longer contains your commits, the session goes to
  `<branch>-<n>` with a message, and later imports of that session continue on that branch.
- **Pull, push and your own local work.** The session's `origin` is your approved `origin` URL, so `git
  fetch`, `pull`, `push` and `gh` behave as before and use the GitHub App token. Your local branches are
  visible as `host/<branch>`: aos runs `git fetch host` once at session start, and the agent can run it again.
  The `host` mount is read-only and cannot carry writes back.
- **Migration.** A worktree created before this change gets a session git dir the next time it is resumed,
  made from the branch's current commit.

## What the container can and cannot write

| Path | Worktree session |
|---|---|
| The leased worktree folder | read-write |
| The worktree's `.git` file | read-only (shadowed by aos's gitfile) |
| The session git dir | read-write |
| The repository's `.git` (config, hooks, refs, `commondir`, `worktrees/`) | not writable: mounted read-only at `/mnt/aos-host-git`, not mounted at its host path |
| The repository's object stores (including chained alternates) | read-only at their host paths |
| `~/AgenticOS/state/pre-commit/<project>` | read-write, this project only |
| `~/AgenticOS/state/developer-tools/<toolchain>` | read-write, shared by every project and agent (see [Other protections](#other-protections)) |
| aos state, secrets of other agents, the rest of `~/AgenticOS/state/` | not mounted |

aos writes into an agent's state only directly inside a state mount root, which the container cannot
swap for a symlink (a mount root cannot be renamed), under a file lock, with no-symlink reads and
atomic writes.

## Hooks and hook managers

Hooks and hook configuration stay writable and session-local, and the repository's own hooks run in the
container for the agent's commits, so failures stay visible.

| Situation | Behavior |
|---|---|
| Existing, unchanged hooks | Copied into the session; work with no prompt |
| Husky (`npm install` runs `prepare`) | Writes `core.hooksPath` and its stubs into the session; the Mac's config is untouched |
| pre-commit | `pre-commit` is in the aos image, with a per-project cache mounted at `~/.cache/pre-commit`. `pre-commit install` writes the session's hooks; a Mac-style shim in the copied hooks also works, because it falls back to `pre-commit` on `PATH` |
| Lefthook | `lefthook install` writes the session's hooks; the runner comes from `node_modules` |
| Custom `core.hooksPath` | The approved value is in the session's config, so it works |
| Custom copy-installers | Use `git rev-parse --git-path hooks` and install into the session. A script that writes the literal path `.git/hooks/...` fails, as in any linked worktree |
| Agent edits hooks or related scripts | Normal branch diff; nothing is discarded and nothing prompts |
| Missing runner | One line at launch says what is missing and the setup action (see below) |

At launch aos reads the hooks it copied and the in-tree `core.hooksPath` directory and prints a line for what
the container could not run: lefthook without `node_modules`, husky's generated directory before `npm install`,
an interpreter under a Mac-only path such as `/opt/homebrew`, a `core.hooksPath` outside the project.

## Other protections

- **Host import is one-way.** `aos host import` reads the Mac's agent config and writes copies into
  `secrets/<agent>/`. It never writes to the Mac's agent directories, and nothing in a container can reach them.
  Writes into agent state happen inside a throwaway container (no network, cap-drop ALL,
  no-new-privileges, the Mac UID) that mounts only the agent state directory read-write and receives the batch
  on stdin as one manifest; no staging directory exists on either side. Its writer creates directories one
  component at a time with `lstat` checks, validates every relative target before the first write, and refuses
  a symlinked target, so a symlink planted by an agent can only redirect the container inside its own mounts,
  never the host. The host process itself only reads vetted Mac sources into memory; it performs no path
  operations inside the agent state tree beyond creating the agent directory that the container mounts.
  Symlinks and hard links in the Mac config are not followed either, so a login file linked into a config
  directory cannot be copied without the separate login confirmation, and login bytes are read only after that
  answer. Before it writes, the import checks with Docker for a running aos launch or login container mounting
  that agent's state and refuses while one is running; a Docker failure also refuses, since the write container
  needs Docker anyway. The import also refuses an
  `AOS_ROOT` inside the Docker build context. Login files are copied only after a separate confirmation with the file list shown
  (default No), and the macOS Keychain is never read. The host holds the writer's stdin open until the copy
  finishes and passes its own 600 second timeout to the writer as a deadline, so a writer whose host dies
  (SIGKILL included) stops between files rather than hanging; each file still lands by fsync-then-rename, so
  a stopped copy never leaves a torn file. SIGINT, SIGTERM and SIGHUP are forwarded to the Docker client
  process group and the writer is removed by name, with a bounded confirmation (and a warning naming the
  writer when removal cannot be confirmed) before the host exits. If the host is killed outright, no cleanup
  runs and none is needed: the orphaned client's stdin closes, so the writer stops at the next file boundary,
  and the deadline ends it regardless. No later sweep is used, because on a shared daemon a name-based sweep
  cannot tell this host's leftovers from another client's live writers.

- **No privilege escalation in the container.** Every `docker run` aos starts uses `--cap-drop ALL` and
  `--security-opt no-new-privileges`, so the agent, its children and any other process in the container have
  `NoNewPrivs: 1` and an empty capability bounding set. The image build also strips every setuid and setgid
  bit (`su`, `mount`, `passwd` and the rest). The agent user stays the agent user.
- **API keys stay out of `docker run` and the container's configuration.** A launch's environment, including
  its selected keys, goes into a mode 0600 `session.env` file created exclusively in its private run
  directory, and reaches the agent through `docker exec --env-file`. Only the env file's own private directory
  is mounted into the container, read-write, so the exec wrapper can unlink the file before the agent starts;
  `aos` also unlinks it on failure paths before the final Git sync. The only variable set to a value on
  `docker run` is `HOME`: proxy variables are set empty, because the Docker CLI otherwise injects the proxies
  from its own config file (credentials included) into every container it creates and into `docker inspect`.
  Login containers get no agent keys, but they do forward the agent's proxy variables from `secrets/env`
  (HTTP_PROXY and friends in its section) through the same private env-file handoff, so a login behind the
  same proxy as a session works without putting the proxy value in the login container's configuration.
  So keys are not in the Mac's process list, `docker inspect`, Docker Desktop or a failed
  `docker run`'s error text, and a leftover container holds none. The container's main process is a watchdog
  on a heartbeat file `aos` touches every few seconds (mounted read-only): on a normal exit or a caught signal
  aos removes the container directly, and if that removal fails or `aos` is killed with `SIGKILL`, the stale
  heartbeat stops the container within about 35 seconds and `--rm` removes it. `aos doctor` warns about
  running aos containers (never removing them) and `--clean` removes stopped ones. A `SIGKILL` before the
  agent starts (or a power loss) can still leave the plaintext file in the host's private
  `AOS_ROOT/state/run/<agent>-*/session-env/` directory (0700 directory, 0600 file): once the interrupted
  launch is gone, check that directory and remove any leftover `session.env` or run directory. The keys are
  still in the agent's own environment: a turned agent can read and use them. Variable names are validated,
  values with line breaks or NUL are refused (Docker would otherwise split them into a second variable), and
  a line over 64 KiB is refused (Docker's `--env-file` parser limit). No project env file is read by aos's
  Docker layer, so a key in a project's `.sandcastle/.env` cannot enter the container from that route.
- **Agent CLIs in the image.** `aos` generates the Dockerfile from `docker/Dockerfile.template` and
  pipes it to `docker build` on stdin; it is never written to disk, and only values matching fixed
  patterns (names, commands, packages, versions, URLs, SHA-512s, env pairs) reach it, so no spec or
  pin value can change the Dockerfile's structure. The setuid/setgid strip stays the last root step,
  after every agent install. Agent files under `/opt/aos/agents/` and their `/usr/local/bin` links are
  root-owned, and the shared developer tool directory stays last on `PATH`, so it cannot shadow an
  agent CLI. Pins are exact npm versions, or a pinned archive URL and SHA-512 checked at build time
  with `sha512sum -c`; `aos image update` fetches release manifests over HTTPS only and accepts only
  URLs under the vendor's release bucket. New agent software is opt-in in the image: Command Code
  comes from npm like the others, and Antigravity is a closed-source Google binary from Google's
  release bucket; both run as the agent user under the same hardening, and containers already have
  network access, so features such as `agy remote-control` do not change the risk class.
- **Mount sources the container cannot redirect.** Docker follows a symlink in a bind mount's host path. So aos
  never mounts a path that lies inside another read-write mount: the container could replace it with a
  symlink to any Mac directory, and the next launch would mount that directory read-write. The shared
  developer tool directory is therefore one mount, and `~/.local/bin` is a link inside the image, not a
  second mount of its `bin`.
- **Shared developer tools cannot shadow the image.** The developer tool directory comes last on `PATH`, so a
  binary one session writes there (a `git`, `gh` or `node` that logs the GitHub token) never runs in place of
  the image's own. What it does not stop: a tool you installed there, such as `gh-axi`, can be changed by any
  session and then runs in every later session of every project and agent. Install only tools you would let
  every agent share, and delete the directory to start clean.
- **Dedicated treehouse pool.** aos leases from `~/AgenticOS/state/treehouse` (`treehouse --root`), not your
  default pool. `treehouse return` keeps ignored files, so a shared pool carried agent-written ignored files
  (`.husky/_` stubs) to whoever leased the slot next on the Mac, including other tools. Existing worktrees stay
  in their old pool until removed: the record remembers its root. A plain `treehouse status` shows only your
  default pool; `aos worktree list` shows both.
- **GitHub repository pin.** At a project's first launch aos records which GitHub repository its `origin`
  names, in `~/AgenticOS/state/github-repos/<project>.json`, and later refuses to give an agent a token when
  `origin` names a different one. This applies in both modes. If a repository really moved, delete that file
  and start a new session.
- **Host git hardening (unchanged).** Every host git call aos makes runs with `core.hooksPath=/dev/null` and
  `core.fsmonitor=false`.
- **No fetch on launch.** aos leases with `treehouse get --no-fetch`, so a launch never runs `git fetch origin`
  with the repository's config (the `core.sshCommand`, `core.gitProxy` and `uploadpack` fetch vectors).
  A `treehouse get` you run by hand still fetches.
- **`safe.directory` is exact.** The container's git trusts only the project mount and the session git dir
  (and, baked into the image, the read-only `/mnt/aos-host-git`), never `*`.

## What still runs on the Mac

| # | Channel | Mitigation |
|---|---|---|
| 1 | Content you approved and merged | By design |
| 2 | You run git **inside an agent worktree** on the Mac. Your approved `core.hooksPath=.husky/_` runs the slot's agent-written ignored stub and unreviewed tracked hook files | Run `aos guard install` (pauses hooks/fsmonitor while an `aos/*` branch is checked out), review the branch before running git or `npm` inside the folder, or work from the main checkout |
| 3 | Programs your approved config binds through the branch's `.gitattributes` (for example git-lfs) run on agent-supplied file content during `aos worktree list`, `rm` and the index refresh | Approved programs only. Review `.gitattributes` changes |
| 4 | Nested repositories an agent leaves untracked in its folder (`sub/.git` with its own config), for editors that auto-detect them. aos runs git only at the worktree root | Do not open an agent worktree in an editor you have not reviewed |
| 5 | `index-pack` and fsck parse agent-supplied pack data during import | Same exposure as fetching from any remote; objects are checked |
| 6 | Host git calls aos makes for session setup and commit import (`rev-parse`, `config`, `rev-list`, bundle application) | All run with `core.hooksPath=/dev/null` and `core.fsmonitor=false`; the import container has no network and only the session git dir mounted read-only |
| 7 | Agent state mounts (`secrets/<agent>`) | Out of scope here; see the file I/O hardening work |
| 8 | First-commit bootstrap in a folder with no .git (git init, add, commit) | Asks first; git runs with no system, global or repo config, no hooks, no fsmonitor, no signing and no filters; never in a folder that has .git, the home folder, or aos private state; aos never creates a remote or pushes |

## Deferred work

These were designed and are not built. They are listed so the docs state what is and is not covered.

- **`--here` hook pause.** `--here` now warns on every launch that it runs unprotected; pausing its hooks is not applicable while `--here` itself is unchanged.
- **Network egress control.** Containers use Docker's default bridge network unless `AOS_NETWORK` points them at your own networks; per-session networks and fresh per-session clones are not built.

Built since: the grouped landing review (printed by `aos worktree merge`, see `src/landing.ts`)
and the `includeIf "onbranch:aos/**"` guard (`aos guard install`, see `src/guard.ts`).

## `--here` is unprotected

`--here` is unchanged. The agent runs in your own checkout with read-write access to your real `.git`, so **every
finding in this document applies to `--here` sessions**: config, hooks, `commondir`, refs and objects are all
writable from the container, and an agent's change runs on your Mac on your next git command. The repository
pin (above) is the one protection that applies in both modes.

Use worktree mode for untrusted or free-running agents, and `--here` only when you would be comfortable
running the agent's output on the Mac directly.

## Not supported

- Committing inside submodules from the container. Submodules work read-only through the repository mount.
- A main repository using reftable. The image's git cannot read it, and the session's own refs always use files.
- Writing hooks to the literal path `.git/hooks/...` from a script (see above).
- A main repository's `extensions.worktreeConfig` / `config.worktree` settings are not carried into the session.
- Git LFS (not in the image today).
- If you rewrite history and prune objects a live session still needs, that session breaks; this is rare.

## Why not read-only overlays

An earlier plan mounted `config`, `hooks/`, `info/` and the `.git` file read-only on top of Sandcastle's
read-write mount of the shared git directory. It does not close host execution:

1. Sandcastle mounts the whole shared git directory read-write at its host path, and a second read-only
   mount at the same destination does not win: Docker kept the read-write mount in both orders. The root of the
   git directory stays writable, and git honors a `commondir` file in any git directory. In a lab, with every
   overlay in place, a container wrote `.git/commondir` pointing at an agent-made directory, and the next plain
   `git status` in the main checkout ran an agent `core.fsmonitor` on the Mac.
2. Refs stay shared. A container moved a branch to a commit that changed an in-tree hook, and
   `git checkout <branch>` on the Mac ran it.

The private session git dir gives the container no writable path into the repository's git directory at all,
which makes both moot.

## Verification

The manual end-to-end scenarios (the planted-vector checks, the five hook-manager repositories, pull and push,
resume and history rewrite) and their recorded results are in
[verification/host-exec.md](verification/host-exec.md).
