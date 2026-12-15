# agentic-os

Personal agentic OS for software development.

This repository holds `aos`, a small Node/TypeScript CLI. `aos` opens a coding agent's own interactive
interface (Claude Code, Codex, OpenCode, Pi, Command Code or Antigravity; Command Code and
Antigravity are opt-in in the image) for the project you are in, with the agent running in a
Docker container that `aos` starts and attaches to itself, instead of directly on the Mac. You `cd` into a
project and run `aos pi` the same way you would run `pi`: the same interface, the same model picker, the same
keys.

Every launch gets its own git worktree, leased from the project's
[treehouse](https://github.com/kunchenguid/treehouse) pool, so several agents can work on one project at
once without stepping on each other's files. `aos <agent> --here` skips that and runs in the current
repository directly, the way earlier versions of `aos` always did. See "Worktrees" below.

## What runs where

- Agents run only inside the local `aos-dev:local` image (Debian bookworm, Node 24, git, gh, ripgrep, fd,
  Python, `pre-commit`, build tools, and pinned `claude`, `codex`, `opencode` and `pi` CLIs). They never run
  on the Mac.
- Every launch goes through Sandcastle's `interactive()` API with its Docker provider, in `head` mode: the
  project directory is bind-mounted read-write, so the agent's file edits land in the project on the Mac
  directly. In a worktree session its commits are imported into your repository by `aos` ("Worktrees" and
  "Security" below).
- The container sees the project, its git metadata (a private copy in a worktree session, your real `.git`
  with `--here`), and that agent's own login directory from
  `~/AgenticOS/secrets/<agent>/`. It never sees the Mac's `~/.ssh`, `gh` login, `~/.claude`, `~/.codex`,
  OpenCode or Pi homes, and `aos` never reads them. With GitHub access set up ("GitHub access" below) it can
  also pull, push and open pull requests for that one project's repository, and nothing else on GitHub.
- Each launch starts its own throwaway container and removes it when the session ends: on a normal exit, when
  the agent exits non-zero, and on Ctrl-C, `SIGTERM` or a closed terminal (`SIGHUP`). `aos` finds the
  container by a per-launch label, so it never touches another session's container. Each container's main
  process watches a heartbeat file `aos` touches while it runs: if the `aos` process is killed with
  `SIGKILL`, or a removal fails, the heartbeat stops and the container stops and removes itself within
  about 35 seconds. A launch killed while its container is still being created can also leave a container
  that `doctor` does not list; remove it with `docker rm`. `aos doctor` warns about any running aos
  containers, and `aos doctor --clean` removes the stopped ones (see "Commands").
- Each agent logs in once, inside a container. That login is stored under `~/AgenticOS/secrets/<agent>/` and
  shared by every project, so the Mac's own agent logins are never touched, and a token refreshed in a
  container never logs the Mac's own tools out.

## Agent CLI updates

Use `aos image update` to change the versions of the agent CLIs pinned in `docker/agents.lock.json` in
`aos-dev:local`. The image disables Claude Code's background auto-updater, Codex's startup update check,
OpenCode's automatic update checks, Pi's latest-version check, Command Code's update check
(`COMMANDCODE_SKIP_UPDATES`) and Antigravity's (`AGY_CLI_DISABLE_AUTO_UPDATE`). Do not run the agents'
own upgrade commands inside the container.

If you already have an image, run `aos image build` after upgrading aos to pick up these settings.
The image hash covers the generated Dockerfile and the files in `docker/` except the lock file, so a
pin change for an agent that is not in your image does not invalidate it.

### Agents in the image

`aos image build --agents=<list>` chooses which agents the image contains: agent names, `default`
(the four agents built by default) or `all`, comma-separated, for example
`aos image build --agents=default,agy`. Command Code and Antigravity are opt-in; Antigravity is about
340 MB installed. The image records its list in the `aos.agents` label. Without `--agents`, a rebuild
keeps the current image's list, else it uses the defaults. `aos <agent>` and `aos secrets login <agent>`
refuse an agent that is not in the image and print the build command that adds it.

## Persistent developer tools and browser

Global npm installs made by an agent use `/home/agent/.local/share/aos-tools` as their npm prefix. AOS mounts
that directory from `~/AgenticOS/state/developer-tools/` into every agent container. In the image, `~/.local/bin`
is a link to its `bin` directory, so global npm tools and binaries installed in either place survive container
removal and later sessions. These directories come last on `PATH`: a tool installed there adds a command, but
never replaces the image's `git`, `gh`, `node` or agent CLIs. The directory is shared by every project and every
agent, so a tool one session installs or changes runs in all later sessions (see
[docs/security.md](docs/security.md#other-protections)). Install Firstmate tools when needed:

```sh
npm install -g gh-axi && gh-axi setup hooks
npm install -g tasks-axi
npm install -g quota-axi
npm install -g lavish-axi && lavish-axi setup hooks
npm install -g chrome-devtools-axi && chrome-devtools-axi setup hooks
```

`no-mistakes` is a Linux release binary rather than an npm package. The image points its official installer at
the same mounted tool directory:

```sh
curl -fsSL https://raw.githubusercontent.com/kunchenguid/no-mistakes/main/docs/install.sh | sh
```

This directory holds Linux executables and npm packages, not Mac tools. AOS separates it by Linux architecture,
Debian release and the image's exact Node version, keeping native npm modules with a compatible Node ABI. A
rebuild with the same toolchain reuses installed tools. A different architecture or Node version gets a new
directory; old installs remain on disk but must be reinstalled into the new one. The npm download cache alone
is not used as installed tool storage.

The image includes Playwright 1.64.0 and its matching Chromium, plus the browser libraries and fonts. The
non-root agent launches this browser through `CHROME_DEVTOOLS_AXI_EXECUTABLE_PATH`; AOS configures
`--no-sandbox` and `--disable-dev-shm-usage` because Sandcastle does not configure Chromium's inner sandbox or
shared-memory size; the AOS container supplies the isolation boundary. Changing the Playwright pin and running
`aos image build` replaces the image's browser and executable path together. The browser is image content, not
part of the persistent tool directory, so it is refreshed by rebuilding the image.

The image also includes Debian's tmux package, and AOS pre-creates its writable `~/.local/bin` install path.
Firstmate workers can use tmux without building it from source or needing root; treehouse binaries installed
there persist with the rest of the toolchain. Tmux uses `screen-256color` in the image so it does not require a
`tmux-256color` terminfo entry that Debian Bookworm does not provide by default.

## Requirements

- macOS with Docker Desktop running. Linux with Docker should work too but is untested.
- Node.js 24 or newer.
- The [treehouse](https://github.com/kunchenguid/treehouse) CLI for `aos <agent>`'s worktrees.
  `aos treehouse install` puts the pinned release in `~/AgenticOS/bin/` (no sudo). `AOS_TREEHOUSE_CMD` (a path
  or a command on `PATH`) overrides it; without either, the `treehouse` on `PATH` is used.
  Not needed for `aos <agent> --here`. `aos doctor` and every worktree-leasing launch point at
  `aos treehouse install` and at `--here` if `treehouse` is missing.

## Install and first run

```sh
git clone https://github.com/codeVerine/agentic-os.git
cd agentic-os
npm install            # also compiles TypeScript to dist/
npm link               # puts `aos` on your PATH

aos init               # creates projects, state/developer-tools, and private secrets
aos treehouse install  # installs the pinned treehouse CLI into ~/AgenticOS/bin (no sudo)
aos image build        # builds aos-dev:local with your Mac UID/GID (a few minutes the first time)
aos image build --agents=default,command-code,agy   # optional: also include Command Code and Antigravity
aos doctor             # checks Docker, the image, each agent's login and keys, and leftover containers

aos secrets login codex      # once per agent you want to use (see below)
aos secrets login claude
aos secrets login opencode
aos secrets login pi
aos secrets login command-code   # optional, with the image built above
aos secrets login agy            # optional, with the image built above

mkdir -p ~/code/demo && cd ~/code/demo
aos pi                 # offers git init and a first commit, then opens Pi on this project
```

Set `AOS_ROOT` to use a directory other than `~/AgenticOS`.

Run the launchers from any directory inside a git repository, wherever it lives; `AOS_ROOT/projects/` is
only a convenient optional place for projects. The project is the git repository root of the directory you run
`aos` in. Only that folder is mounted into the container (or, without `--here`, only the worktree `aos` leased
for it). The agent starts in the same subdirectory you ran it from, or at the worktree root when that
subdirectory does not exist in the worktree, such as an untracked or ignored directory. The repository needs
at least one commit. In a folder with no `.git`, `aos` shows what it will commit and asks before it runs
`git init` and makes a first commit. It leaves out secret-looking files (such as `.env` and `*.pem`), files
with a private key, unreadable files, files over 50 MiB and nested repositories, and lists them in
`.git/info/exclude`. It does not write a `.gitignore`. It runs git without your git config, so the first
commit is not signed, and a folder that needs a git filter (such as Git LFS) is refused. With no terminal to
ask in, pass `--git-init`. A folder with more than 64 MiB of file names, or a `.git` with no commits, is
refused: make the first commit yourself. `aos` never creates a remote or pushes; it prints the `gh repo
create` command to run if you want one.

A linked worktree (`git worktree add`, including one `aos` itself leased from treehouse) works as the
launch directory too: Sandcastle also mounts the main repository's `.git` at its host path so git inside the
container can reach it. A worktree whose `.git` file uses a relative gitdir and a submodule are refused,
because git cannot resolve their repository from inside the container; run `aos` from the main checkout or
the superproject instead. Any other `.git` file, such as one made by `--separate-git-dir`, is refused too,
since the sandbox would have to mount a directory above the git directory.

For `aos <agent> --here`, the container path is `/home/agent/projects/<name>-<hash>`, where `<name>` is the
folder's basename and `<hash>` is the first 8 hex characters of the SHA-256 of its real host path. It is
stable for a folder, and `~/a/app` and `~/b/app` get different paths, so their Claude, Codex, OpenCode and Pi
history and trust entries never collide. Paths containing `:` or `,` are refused, since Docker bind mounts
cannot express them. A worktree `aos` leased itself gets a container path keyed the same way but off its own
branch name instead of its host path; see "Worktrees".

Arguments after the agent name go to the agent CLI unchanged:

```sh
aos claude --resume
aos codex --profile work
aos pi --model openrouter/moonshotai/kimi-k2.6
aos opencode --help
```

While aos prepares a launch (image check, worktree, container start), it shows one status line with a
spinner and the current step. It clears the line before the agent starts. It shows nothing extra when
stdout or stderr is not a terminal.

## Reuse the agents on this Mac

`aos host import [agent ...]` reuses the agents installed on this Mac. Run it after `aos image build` (the
copy step writes through a short-lived container from that image); `aos init` prints this reminder.
For each agent (claude, codex, opencode and pi) aos shows a plan and asks before it copies or changes anything.
Every question defaults to No, and nothing is asked or copied without a terminal. The plan and the questions are
shown on stderr, so both the terminal that asks the questions and the one that shows the plan must be present;
`aos host import` refuses to run otherwise.


- Pin the agent CLI in the image to the version on this Mac, when that version is published on npm. The pin lives
  in `docker/agents.lock.json`. `aos image update` and an aos upgrade reset pins to the aos defaults, so run
  `aos host import` again after either to match this Mac.
- Copy the agent config (settings, instructions, skills, commands, hooks, themes and similar directories) into
  `secrets/<agent>/`. For Claude only the `mcpServers` of `~/.claude.json` are copied, merged into any existing
  file; the rest of that file holds account and per-project host state. For OpenCode the Mac `config.json` is not
  copied because aos owns that file; move those settings to `opencode.json` to import them.
- Copy login files only after a separate question that lists the files. The Mac and the containers then share one
  login. If that login uses a refresh token, the side that refreshes first can sign the other side out;
  `aos secrets login <agent>` gives the containers their own login instead. Claude Code on a Mac keeps its login
  in the Keychain, and aos never reads the Keychain, so that question does not appear for Claude.

While copying, aos rewrites host-only values for the container: a loopback URL (`127.0.0.1`, `localhost`, `[::1]`
or `0.0.0.0`, with a scheme) becomes `host.docker.internal`, and a path under the agent's Mac config directory
becomes the matching container path. Other host paths stay as they are; the plan reports a count of them per
file, never the values, because Mac
binaries and paths do not exist in the Linux container. Keys that the Mac config reads from shell environment
variables are not copied; put them in `secrets/env`. A few keys are dropped so sessions keep full autonomy:
Claude `permissions.defaultMode`, `skipDangerousModePermissionPrompt` and `sandbox`, Codex `approval_policy` and
`sandbox_mode`, OpenCode `permission`, and Pi `defaultProjectTrust`.

The import is one-way: aos only reads the Mac agent directories and never writes to them. Changed files already in
`secrets/<agent>/` are first copied to `secrets/<agent>/.aos-backup/<stamp>/`, and the live file is atomically
replaced only after its replacement is fully written. Large items (over 2000 files or
100 MB, or single files over 10 MB) are listed as not copied. Symlinks in the Mac config are not followed: a
linked file or directory is listed as not copied (by its path in the tree), so a login file linked into a skill
directory can never ride along with a config copy. A hard-linked file is refused the same way. The host never
writes into the agent state tree directly: vetted files are passed to a short-lived container on stdin (no
staging directory anywhere), and it copies the backups and atomically replaces the live files inside the
state mount. If a session for the agent is still running when the copy starts, the import refuses; Docker must
be reachable for the check and for the write container. The host keeps the writer container's stdin open until
the copy finishes, so the writer stops between files if its stdin closes early (for example when the host
process is killed), under the same 600 second limit on the host and inside the container; interrupting the
import with Ctrl+C forwards the signal to the Docker client and removes the writer by name (warning with
the writer name if removal cannot be confirmed). If the host is killed outright, no cleanup runs and none is
needed: the orphaned client's stdin closes, so the writer stops at the next file boundary, and the deadline
ends it regardless. The import also refuses an `AOS_ROOT` inside the install's
`docker/` build context, so imported logins can never be sent to the Docker daemon as build context, and refuses
an `AOS_ROOT` inside a git project folder or its `.git` directory, which a session could mount. Keep the aos state root outside projects.

Re-running the import replaces config changes made since the last import, including entries aos itself added at
launch (Codex project trust tables, for example), after backing the replaced files up. Launch adds its own
entries back when a project is launched again. Start new sessions to use the imported config.

With Docker engines other than Docker Desktop (for example Colima), a server on the Mac that listens only on
127.0.0.1 can be out of reach at `host.docker.internal`. Make it listen on the Docker gateway address too.

## Commands

| Command | What it does |
| --- | --- |
| `aos init` | Creates `AOS_ROOT` with an optional `projects/`, `secrets/` (0700), `secrets/env` (0600) and one login directory per agent. Safe to re-run; it resets the secrets permissions. |
| `aos host import [agent ...]` | Offers to pin each agent to the version on this Mac and copy its Mac config into `secrets/<agent>/` (login files only after a separate question). See "Reuse the agents on this Mac". |
| `aos doctor [--clean]` | Checks that Docker is reachable (including Docker Desktop's `~/.docker/run/docker.sock`), that `aos-dev:local` exists, matches your UID/GID and was built from this version of `docker/`, that `secrets/env` parses, whether GitHub access is configured and its key is usable, that `treehouse` is available (vendored `AOS_ROOT/bin/`, `AOS_TREEHOUSE_CMD` or `PATH`) and meets the minimum version, and which agents have a saved login or keys. It also reports stopped `aos-dev` containers left behind by sessions that could not clean up after themselves (for example after a `SIGKILL`, or a Docker restart, which shows as `Exited (255)`), and `aos doctor --clean` removes them. It only touches stopped containers that aos launched (labelled `aos.launch`) or old `sandcastle-*` containers from `aos-dev:local`, never a running session. |
| `aos image build [--agents=<list>] [docker build args]` | Builds `aos-dev:local` from the generated Dockerfile (from `docker/Dockerfile.template` and `docker/agents.lock.json`) with `AGENT_UID`/`AGENT_GID` set to your Mac user, and labels it with a hash of the generated Dockerfile and `docker/` (except the lock file) and with its agent list. Launches, logins and `aos doctor` refuse an image whose labels do not match the installed aos, so rebuild after upgrading aos. |
| `aos treehouse install [--force] [--version=X]` | Downloads the pinned treehouse release into `AOS_ROOT/bin/` (no sudo) and verifies it runs. Skipped when a working binary is already there unless `--force`. |
| `aos image update [--check] [--yes]` | Checks the pinned agent CLIs against npm, shows what would change, and rebuilds the image after confirmation (`--check` only reports). |
| `aos guard <install\|remove\|status>` | Pauses hooks and fsmonitor on the Mac while an `aos/*` branch is checked out, via one `includeIf` line at the end of that repo's own config. Run inside each project checkout; `status` reports the state. |
| `aos github setup [--force]` | Creates the GitHub App that gives agents pull, push and PR access, through GitHub's App manifest flow with one confirmation click in the browser. Saves its key to `secrets/github-app.pem` (0600), sets `AOS_GITHUB_APP_ID` and `AOS_GITHUB_APP_KEY_FILE` in `secrets/env`, and checks the install. See "GitHub access". |
| `aos github ruleset <owner/repo> [--dry-run]` | Creates the `aos` branch ruleset on that repository (all branches: block deletions and force pushes), with your own `gh` auth. The App's token cannot do this itself. |
| `aos secrets login <agent> [args]` | Runs the agent's own login flow in a throwaway `aos-dev` container that mounts only that agent's login directory. Extra arguments go to the agent's login command. |
| `aos claude` / `aos codex` / `aos opencode` / `aos pi` / `aos command-code` / `aos agy` `[args]` | Leases a fresh worktree from the project's treehouse pool and opens the agent's interactive interface in it. See "Worktrees". |
| `aos claude --here` / etc. `[args]` | Opens the agent's interactive interface in the current directory, no worktree. |
| `aos claude --git-init` / etc. `[args]` | Same as aos claude, and in a folder with no .git, makes the repository and first commit without asking. |
| `aos worktree list` | Lists this project's aos-leased worktrees: id, agent, lease state, branch, clean/dirty, merged/unmerged. A session whose commits are waiting to be imported is imported first (or marked `unsynced` while its agent still runs). |
| `aos worktree merge <id>` | Imports that session's commits, then merges its branch, locally, into the branch checked out in the project's main checkout, whichever of its worktrees you run the command from. |
| `aos worktree rm <id> [--force]` | (Also spelled `remove`.) Returns the lease, removes the session's git directory and deletes the branch. Imports the session's commits first, and refuses while an `aos` process is still running an agent in it (even `--force` cannot override a live launcher), or on uncommitted changes or a branch not yet merged into the main checkout's current branch, unless `--force`. Removal also refuses while a container from an earlier launch of that worktree still exists on the Docker daemon recorded with the lease (or while that daemon's state cannot be confirmed); restore that endpoint and stop the container there to proceed, or use `--force` to discard the lease without confirming Docker state, accepting that a surviving container could still write to the folder. Run from the main checkout or any of its worktrees, it checks against the main checkout. A worktree whose treehouse lease already ended outside `aos` is left alone, since its folder may now belong to another session; only its record and branch are removed. |
| `aos worktree prune` | Runs the same removal as `rm`, without `--force`, on every worktree that is already merged and clean, skipping any an `aos` process is still running an agent in. |

## Worktrees

`aos <agent>` (without `--here`) leases a worktree from aos's own
[treehouse](https://github.com/kunchenguid/treehouse) pool (`~/AgenticOS/state/treehouse`), checks out a fresh branch under `aos/` on it
(`aos/<agent>/<timestamp>-<random>`), and runs the agent there instead of in the directory you ran `aos`
from. Several agents, or several runs of the same agent, can then work on one project at once, each on its
own branch and its own files, without waiting on each other or on git status in a shared checkout.

- **Base commit.** The new branch starts from the `HEAD` of wherever you ran `aos` from, not from whatever
  commit treehouse happened to leave the leased worktree on. `aos` leases with `treehouse get --no-fetch`,
  so a launch never waits on the project's remote and works with it unreachable or without credentials on
  the Mac.
- **A private git directory per session.** The worktree folder keeps its approved `.git` file on the Mac. Inside
  the container a different `.git` file points at a git directory under `~/AgenticOS/state/gitdirs/` with
  its own config, hooks, refs and index, started from your approved config and hooks, that borrows your
  repository's objects read-only. Agent commits, `npm install` with husky, `pre-commit install` and the like
  therefore change only that session. About a second after each agent commit, and again when the session
  ends, `aos` imports the session branch into your repository (through a throwaway container with no
  network), so `git log` and `git status` in the worktree stay current. If you commit on that branch from the
  Mac meanwhile, those commits are never discarded: a session that does not contain them is imported as
  `<branch>-<n>`. Your own local branches are visible in the session as `host/<branch>` (read-only).
  Branches the agent makes besides its session branch stay in the session unless it pushes them. See
  [docs/security.md](docs/security.md).
- **The lease stays held.** Unlike a plain `treehouse get`, `aos` never returns the lease when the agent's
  session ends: the worktree and its branch are kept until you explicitly run `aos worktree rm` (or
  `prune`), so treehouse's own prune and destroy leave it alone in the meantime. Landing the work: run
   `aos worktree merge <id>` to merge it into the branch checked out in your main checkout, then
   `aos worktree rm <id>` to release the lease and delete the now-merged branch. Merge prints a grouped
   landing review first: every changed file that will run on the Mac (hook scripts, including those under an
   in-tree `core.hooksPath`, hook-manager config, `.gitattributes`, `package.json` scripts and package-manager
   config such as `.npmrc` and `.yarnrc.yml`), matched case-insensitively. `aos worktree prune` does
   both steps for every worktree that already qualifies.
- **Resume and continue land you back in the right worktree, automatically.** Claude's `-r`/`--resume`/`-c`/
  `--continue`, Codex's `resume` subcommand, OpenCode's `-c`/`--session`, and Pi's `-c`/`-r`/`--session[-id]`
  all scope their own session lookup to the directory the agent is running in, so `aos` detects those flags
  and picks a worktree for you instead of leasing a new one, so there is no separate `aos` session flag to remember or
  pass. Long flags are recognised in both `--flag value` and `--flag=value` form:
  - **An explicit session id** (`claude --resume <id>`, `codex resume <id>`, `opencode --session <id>`,
    `pi --session <id>`/`--session-id <id>`) is looked up in that agent's own history under
    `~/AgenticOS/secrets/<agent>/` on the host (the same place a launch mounts into the container) and
    mapped back to whichever worktree it belongs to, however old. A session that ran in the project's own
    checkout instead (started with `--here`, or before worktree support) resumes there, exactly as `--here`
    would, without leasing anything. This works for Claude, Codex and Pi, whose
    history is either indexed by session id on disk (Claude, Codex) or laid out one directory per worktree
    the same way (Pi). **OpenCode keeps its sessions in a single SQLite database with no documented
    per-session-id index**, so `aos` cannot map an explicit `--session <id>` to a worktree reliably; it falls
    back to the most recently used OpenCode worktree instead and says so on stderr. If the id truly isn't the
    most recent one, `cd` into the right worktree (`aos worktree list` prints its path) and run
    `aos opencode --session <id> --here` from inside it.
  - **A bare flag with no id** (`-c`/`--continue`, or `--resume`/`-r` with nothing after it) lands you in the
    most recently used worktree for that agent in this project. A bare `--resume`/`-r` then opens that
    agent's own picker, which (same as the id lookup above) only lists sessions that ran in that one
    worktree, not every session you've ever had on this project.
  - If neither finds an existing worktree for this project and agent, `aos` says so on stderr and leases a
    new one, same as a plain launch.
  - A worktree that another `aos` process is still running an agent in is refused, with that process's pid
    in the message, because two agents in one worktree would edit the same files and write the same
    transcript. One whose treehouse lease ended outside `aos` is not resumed either: treehouse may have
    given its folder to another session, so `aos` leases a new worktree instead. Checking and claiming a
    worktree happen together under the project's registry lock, and `aos worktree rm`/`prune` re-check
    under that same lock before they return a lease, so two `aos` processes never end up in one worktree.
  - A worktree is only resumed after `treehouse status` positively shows its recorded lease on that
    folder and the recorded `aos/` branch is checked out there. When treehouse is unavailable or does
    not list the folder, or the branch was switched, `aos` refuses with a message instead of guessing.
  - The agent starts in the same directory of the worktree it started in, wherever you run the resume
    from, because every agent keys its conversations by working directory. Worktrees created before
    `aos` recorded this resume at the worktree root.
- **Container path.** Each worktree's container path (`/home/agent/projects/<name>-<hash>`) is hashed from
  the project and its own `aos/` branch name, not from the worktree's host path. treehouse reuses the same
  host directory for later, unrelated leases once one is returned, and since the container path is what keys
  Claude, Codex, OpenCode and Pi's own history, this keeps a later, unrelated session in a reused pool slot
  from ever landing in an earlier one's conversation.
- **`--here` is unaffected.** `aos <agent> --here` never leases a worktree, never creates a branch, and its
  resume/continue flags behave exactly as they did before worktree support: scoped to whatever directory you
  ran it from.
- **Its own pool.** aos leases with `treehouse --root ~/AgenticOS/state/treehouse`, so a slot an agent wrote
  ignored files into (`node_modules`, husky's generated stubs) is only ever leased to another agent container,
  never to your own `treehouse get` or another tool. A plain `treehouse status` shows only your default pool;
  `aos worktree list` shows aos's. Worktrees leased before this change stay in the default pool until
  removed, and the first session in aos's pool builds its dependencies again. treehouse's own
  `treehouse.toml` still controls how large a pool grows; `aos` does not manage that file.
- **Hooks keep working.** The repository's git hooks run inside the container for the agent's commits and
  failures stay visible. Husky, pre-commit, lefthook and a custom `core.hooksPath` or copy-installer all
  work, and `pre-commit` is in the image with a per-project cache. When a hook cannot run in the container
  (lefthook before `npm install`, a Mac-only interpreter path), `aos` prints one line with the fix at launch.
- **Out of scope.** The host `aos` commands do not open a PR or push anywhere, and they never fetch from the
  repository's remote (the lease uses `--no-fetch`; only `treehouse` run by hand does).
  Agents can pull, push and open PRs through their own GitHub access ("GitHub access" below); "merge" is a
  local `git merge`, same as you'd run by hand. A reviewed, grouped approval before merging the changes that
  will run on your Mac (hook scripts and hook-manager config) is not built; review the branch's diff yourself
  ("Security").

## Subscriptions and API keys

### Agent logins

Each agent keeps its container login under `~/AgenticOS/secrets/<agent>/`, mounted at the place the agent
expects it:

| Agent | `aos secrets login` runs | Stored in | Mounted at |
| --- | --- | --- | --- |
| Claude Code | `claude auth login`: open the printed URL on the Mac, sign in with your Claude subscription, paste the code back | `secrets/claude/` | `~/.claude` (`CLAUDE_CONFIG_DIR`) |
| Codex | `codex login --device-auth`: open the printed URL on the Mac and enter the one-time code for your ChatGPT (Codex) subscription | `secrets/codex/` | `~/.codex` (`CODEX_HOME`) |
| OpenCode | `opencode auth login`: pick OpenCode Zen or OpenCode Go for the OpenCode subscription and paste its key | `secrets/opencode/{data,config,state}/` | `~/.local/share/opencode`, `~/.config/opencode`, `~/.local/state/opencode` |
| Pi | Pi's own interface: type `/login`, pick the provider, follow its prompts, then quit | `secrets/pi/` | `~/.pi/agent` (`PI_CODING_AGENT_DIR`) |
| Command Code | `cmd login`: paste an API key from commandcode.ai Studio | `secrets/command-code/` | `~/.commandcode` |
| Antigravity | `agy login --no-browser`: open the URL on the Mac, sign in, paste the code | `secrets/agy/` | `~/.gemini` (and `~/.gemini/antigravity-cli`) |

Notes:

- Codex's "Sign in with ChatGPT" browser option does not work in a container, because its callback server
  listens inside the container. Use the default device-code flow. `aos secrets login codex --with-api-key`
  reads an API key from stdin instead.
- You can also log in from the agent's own interface during a normal launch (`/login` in Claude Code or Pi,
  `/connect` in OpenCode). The result lands in the same directory and every project uses it.
- Login directories also hold each agent's settings, transcripts and history, so resuming a session works
  per project as it does on the Mac.

One login serves every project, including several sessions running at once. All containers run in the same
Docker Desktop Linux VM and see the same files, and file locks taken in one container block the others, so
an agent's own lock files work across containers as they do between processes on one machine:

- Claude Code and Pi lock their credential files while refreshing tokens.
- Codex (0.158) re-reads `auth.json` before refreshing its ChatGPT tokens, but its refresh lock only covers
  one process, and every refresh replaces the refresh token. Two containers refreshing at the same moment
  would send the same refresh token, and the second would be rejected as already used. `aos codex` therefore
  starts a small local server in each container (`docker/codex-refresh.mjs`) and points Codex's refresh
  requests at it. It runs each refresh under a lock directory in `secrets/codex/` and gives a refresh that
  still carries the replaced token the same new tokens, so only one refresh reaches OpenAI.
- OpenCode (1.18.33) keeps logins in `auth.json`. The OpenCode subscription (Zen or Go) and API keys never
  refresh, and neither does a GitHub Copilot login. OpenCode's built-in ChatGPT login does refresh with the
  same rotating tokens as Codex, under an in-process guard only, and OpenCode offers no way to redirect it.
  Use `aos codex` for the ChatGPT subscription when several sessions may run at once.

Codex's background server keeps pid and socket files that only make sense inside one container, so `aos`
also gives each Codex launch a fresh directory for them.

### API keys: `~/AgenticOS/secrets/env`

`secrets/env` holds API keys as `KEY=VALUE` lines and must stay mode 0600. Each launch passes a container
only the keys its agent uses:

- `claude`: `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_OAUTH_TOKEN`
- `codex`: `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `CODEX_API_KEY`, `OPENROUTER_API_KEY`
- `command-code`: `COMMAND_CODE_API_KEY`
- `agy`: `GEMINI_API_KEY`, `GOOGLE_GEMINI_BASE_URL` (agy uses the key only with
  `"modelProvider": "gemini"` in `secrets/agy/antigravity-cli/settings.json`)
- `opencode` and `pi`: the Anthropic and OpenAI keys above, `OPENROUTER_API_KEY`, `OPENCODE_API_KEY`,
  `AI_GATEWAY_API_KEY`, and the common provider keys (`GEMINI_API_KEY`, `GROQ_API_KEY`, `DEEPSEEK_API_KEY`,
  `MISTRAL_API_KEY`, `XAI_API_KEY`, and others listed in `src/agents/providerKeys.ts`). Pi also gets
  `ANTHROPIC_OAUTH_TOKEN`.

For a key with any other name, such as another router provider's key, put it under an `[agent]` section.
Keys in a section go to that agent only:

```ini
OPENROUTER_API_KEY=sk-or-...

[pi]
MY_ROUTER_API_KEY=...

[opencode]
MY_ROUTER_API_KEY=...
```

`aos doctor` warns about top-level keys that no agent would receive. `AOS_GITHUB_APP_ID` and
`AOS_GITHUB_APP_KEY_FILE` are read by `aos` itself, never passed to a container, and are not warned about
(see "GitHub access").

A key reaches the agent as an environment variable, but never through `docker run -e` or the container's
configuration: `aos` writes the launch's environment to a mode 0600 `session.env` file in its private run
directory and passes it to `docker exec --env-file` when the agent starts. Only `HOME` is set to a value on `docker run` (proxy variables are set empty, so a proxy with credentials
in the Docker CLI's own config is never injected into the container). So keys do not show in the Mac's
process list, in `docker inspect` or Docker Desktop, or in a `docker run` error message. The exec wrapper
unlinks the env file before the agent starts, and `aos` removes it again on any failure path, so plaintext
keys sit on disk for seconds. `aos` stops the container on a normal exit or a caught signal. If `aos` is
killed with `SIGKILL` before the agent starts (or the Mac loses power), the container stops itself (see
above) while the plaintext file can stay in the private run directory. Once the interrupted launch is
gone, check `AOS_ROOT/state/run/<agent>-*/session-env/session.env` and delete any leftover files and
their run directories. A key value cannot contain a line break, and one line over 64 KiB is refused (Docker's
`--env-file` parser limit). The environment file
is created exclusively and only the launch's own variables are read from it. Agents with built-in support
for the provider pick keys up directly: OpenRouter appears in Pi's and OpenCode's model pickers as soon as
`OPENROUTER_API_KEY` is set.
For a provider an agent does not know, add it to that agent's own configuration inside its login directory,
where it persists for every project:

- Pi: `secrets/pi/models.json`, for example
  `{"providers": {"myrouter": {"baseUrl": "https://router.example/v1", "api": "openai-completions", "apiKey": "$MY_ROUTER_API_KEY", "models": [{"id": "model-id"}]}}}`
- OpenCode: `secrets/opencode/config/opencode.json`, for example
  `{"provider": {"myrouter": {"npm": "@ai-sdk/openai-compatible", "options": {"baseURL": "https://router.example/v1", "apiKey": "{env:MY_ROUTER_API_KEY}"}, "models": {"model-id": {}}}}}`
- Codex: a `model_providers` entry with `env_key` in `secrets/codex/config.toml`.

## GitHub access

Out of the box a container has no GitHub credentials: `git pull`, `git push` and `gh pr create` fail. With a
GitHub App set up, an agent can pull, push its branch and open pull requests for the project it was started
in, using a short-lived token for that one repository.

### One-time setup: `aos github setup`

```sh
aos github setup
aos image build        # once, so the image has the credential helper
aos doctor             # should show "github"
```

`aos github setup` creates the GitHub App for you with GitHub's App manifest flow:

1. It uses `gh api user` for your login (it asks when `gh` is not logged in) and picks a unique App name,
   `aos-<login>-<4 hex>`.
2. It opens your browser to GitHub with the App's settings filled in: contents and pull requests write, no
   webhook, private to your account. Confirm the name and click **Create GitHub App**. This one click cannot
   be skipped, because GitHub has no API that creates an App or downloads its private key.
3. It receives the result on a temporary `127.0.0.1` port (checked against a random `state` value), writes the
   private key to `~/AgenticOS/secrets/github-app.pem` (mode 0600), and sets `AOS_GITHUB_APP_ID` and
   `AOS_GITHUB_APP_KEY_FILE` in `~/AgenticOS/secrets/env`. Other lines of that file are left as they are. The
   client secret and webhook secret GitHub returns are discarded, and nothing secret is printed.
4. It opens the App's install page. Choose **All repositories** so repositories you create later are covered,
   then click Install. `aos` checks with the App's credentials that the installation exists.

It refuses to overwrite an existing `github-app.pem`, and if GitHub access is already configured it says so
and exits. `aos github setup --force` replaces either, for example to create a new App.

### Manual setup

The same result by hand, if you prefer not to use the command:

1. On GitHub, go to Settings, Developer settings, GitHub Apps, New GitHub App.
   - Name: anything, for example `aos-<your-login>`.
   - Homepage URL: any URL. Untick Webhook, since `aos` never receives events.
   - Repository permissions: **Contents: Read and write** and **Pull requests: Read and write**. Leave
     everything else, in particular Administration, at No access. Metadata: Read-only is added automatically.
   - Where can this GitHub App be installed: Only on this account.
2. Create the App, then note its **App ID** (or Client ID) at the top of its settings page.
3. Under Private keys, Generate a private key. Move the downloaded `.pem` file to the Mac's
   `~/AgenticOS/secrets/github-app.pem` and run `chmod 600` on it.
4. Install the App on your account (Install App in its sidebar) and choose **All repositories**, so
   repositories you create later are covered with no further step.
5. Add two lines to `~/AgenticOS/secrets/env`:

   ```ini
   AOS_GITHUB_APP_ID=123456
   AOS_GITHUB_APP_KEY_FILE=~/AgenticOS/secrets/github-app.pem
   ```

6. Rebuild the image once, so it has the credential helper: `aos image build`. Then `aos doctor` should
   show `✓ github`.

### How it works

- The private key stays on the Mac. `aos` signs the App's short-lived JWT itself; the key, the JWT and every
  other repository's token never enter a container.
- A launch resolves its repository from the project's `origin` remote on the Mac. Only `https://github.com/`
  remotes work. An SSH remote (`git@github.com:...`) gets a message with the `git remote set-url origin
  https://github.com/<owner>/<repo>.git` fix, and the session starts without GitHub access.
- Inside the container git uses a credential helper, and `gh` is a small wrapper, that ask `aos` for a token
  only when a command needs one: `git pull`, `git push`, `gh pr create`. They ask through a per-launch
  directory under `~/AgenticOS/state/run/`, mounted into that one container, and `aos` answers only for the
  launch's own repository. A request for any other repository or host is refused.
- A token is limited to that one repository, with contents and pull requests write only. It cannot change
  repository settings or administration. GitHub ties merging a pull request to contents write, so a token
  can also merge pull requests; that is recoverable, unlike a force push (see the next section).
- GitHub installation tokens always expire after one hour and cannot be made permanent. `aos` keeps one
  token per repository in `~/AgenticOS/secrets/github-tokens/` (directory mode 0700, files 0600), shared by every parallel
  session of that repository, and mints a new one only when less than five minutes of the hour remain. A long
  session never notices, because each command asks again. No personal access token is involved.

### Write access means force push, so consider a ruleset

Contents write is what lets an agent push its branch, and GitHub does not separate that from **force
pushes** and **branch deletion**: a token with write access can rewrite or delete any branch of that
repository, including the default branch, unless a rule blocks it. `aos` does not set up server-side rules.
If you want to block them, add a repository ruleset (Settings, Rules, Rulesets, New branch ruleset) that
targets all branches and enables "Restrict deletions" and "Block force pushes". A ruleset can also require
pull requests for the default branch, which stops direct pushes to it.

### Limits

- `aos` takes the repository from `origin` when the session starts, and an agent can edit `.git/config`
  (see "Warning: host git in agent-written projects"). Check `git remote -v` before launching in a
  repository an agent has worked in if the remote matters to you.
- Requests to the host are answered while the `aos` process of that launch is running, which is the whole
  session. A running session cannot use access that was set up after it started.
- Linux hosts work the same way, but are untested like the rest of the Linux support.

## Permissions in the container: everything allowed by default

The container is the sandbox, so every agent starts in full-autonomy mode: no permission prompts, no approval
requests, no inner sandbox, and no "do you trust this folder?" question for a new project. You change any of
it from the agent's own settings, its own command line, or its own interface.

| Agent | Default | Where it is set | Turn prompts back on |
| --- | --- | --- | --- |
| Claude Code | bypass-permissions mode | `permissions.defaultMode` and `skipDangerousModePermissionPrompt` in `secrets/claude/settings.json` | Set `"permissions": {"defaultMode": "default"}` (or `"acceptEdits"`, `"plan"`) in that file. One launch: `aos claude --permission-mode default`. In a session: Shift+Tab cycles the mode and `/permissions` edits the rules. |
| Codex | `approval_policy = "never"`, `sandbox_mode = "danger-full-access"` (its header shows "permissions: YOLO mode") | `/etc/codex/config.toml` in the image, Codex's lowest config layer | Put `approval_policy = "on-request"` and `sandbox_mode = "workspace-write"` at the top of `secrets/codex/config.toml`. One launch: `aos codex -a on-request -s workspace-write`. In a session: `/permissions`. |
| OpenCode | `"permission": {"*": "allow"}` | `secrets/opencode/config/config.json`, the lowest file of OpenCode's global config | Put your own `permission` in `secrets/opencode/config/opencode.json` (or `opencode.jsonc`), which overrides `config.json`, for example `{"permission": {"bash": "ask", "edit": "ask"}}`. A project's own `opencode.json` overrides both. |
| Pi | Pi never asks before running a tool; `defaultProjectTrust: "always"` also loads a project's `.pi/` settings, extensions and skills without asking | `secrets/pi/settings.json` | Set `"defaultProjectTrust": "ask"`. In a session: `/trust`. |
| Command Code | bypass mode | `permissions.defaultMode: "bypass"` in `secrets/command-code/settings.json`; `--trust` on each launch | Set `"defaultMode": "default"`; one launch: `aos command-code --permission-mode default`; in a session: Shift+Tab. |
| Antigravity | `toolPermission: "always-proceed"`, `agentMode: "accept-edits"`, `allowNonWorkspaceAccess: true`; the project is added to `trustedWorkspaces` | `secrets/agy/antigravity-cli/settings.json` | Set `"toolPermission": "request-review"` and `"agentMode": ""`; in a session: `/config`. |

How the defaults are applied:

- Codex's default lives in the image, so nothing in `secrets/codex/` is written for it. `aos codex` only adds
  the `[projects."/home/agent/projects/<name>-<hash>"] trust_level = "trusted"` entry that Codex itself writes when
  you accept its trust prompt, and leaves a `config.toml` that already mentions the project alone.
- Claude Code, OpenCode and Pi have no config layer below the user's own file, so `aos` fills the keys above
  into that file at launch **only when they are absent**. Whatever you set stays, including a value that
  turns the default off. Removing a key brings the default back. A file that is not valid JSON stops the
  launch with an error instead of being rewritten.
- Claude Code's trust prompt has no setting, so `aos claude` sets `CLAUDE_CODE_SANDBOXED=1`, which Claude
  Code treats as "this workspace is already sandboxed".
- Changes to these files apply from the next launch. A project's own `.claude/settings.json` or
  `opencode.json` still overrides the user-level defaults, as it does on the Mac.
- Codex's own sandbox (bubblewrap) cannot create namespaces inside Docker. Turning `sandbox_mode` back on
  makes its sandboxed commands fail, and the model then has to ask you to approve running them outside it.

Full autonomy does not make the container harmless: an agent can still use the network, its own login and the
API keys passed to it, and write anything in the project. See "Deliberately skipped for now".

## Security

The threat is an agent that was turned mid-session (prompt injection through an issue, a web page or a
dependency) and runs with full autonomy. Details, labs and what is deferred are in
[docs/security.md](docs/security.md).

**Worktree sessions (`aos <agent>`, the default) close every git channel that never shows up in a diff.**
The container has no writable path into your repository's `.git`: not its config, hooks, refs, `commondir`,
worktree admin files or objects. An agent's `core.fsmonitor`, filter or merge driver, planted hook, moved
branch or `remote.origin.url` change stays in its session's private git directory, which host git never
opens. aos has its own treehouse pool, so agent-written ignored files do not reach a slot you lease, and each
project's GitHub repository is pinned at its first launch so a retargeted `origin` cannot get a token for
another repository.

What is **not** closed:

- **Tracked hook files are part of your diff.** `.husky/*`, `.githooks/*`, `lefthook.yml`,
  `.pre-commit-config.yaml`, scripts they call and `package.json` install scripts run on the Mac after you merge
  or run git inside the worktree. `aos worktree merge` prints a grouped landing review of exactly these files;
  review it (and the diff) before pushing or installing.
- **Running git or `npm` inside an agent worktree folder on the Mac** uses your approved hooks on agent-written
  files. `aos guard install` pauses hooks and fsmonitor while an `aos/*` branch is checked out. Merge
  from the main checkout instead.
- **`--here` is unprotected.** It runs in your own checkout with read-write access to your real `.git`, so
  every channel above applies, including the config, hooks and refs. Every `--here` launch warns as much.
  Use worktree mode for untrusted agents.
- Docker's default network, the API keys in the agent's own environment (a turned agent can read and send
  them) and the other items under "Deliberately skipped for now".

**No route back to root inside the container.** Every `docker run` aos starts uses
`--cap-drop ALL --security-opt no-new-privileges`, so the agent, its children and any other process in the
container have `NoNewPrivs: 1` and an empty capability bounding set. The image has no setuid or setgid
binaries and no `sudo`; installing system packages from a session was never possible and still is not.
After upgrading `aos`, run `aos image build`: launches refuse the older image until you do.

Every host git call `aos` itself makes still runs with `core.hooksPath=/dev/null` and `core.fsmonitor=false`.
Your own git commands in a project you ran `--here` in have no protection.

## Deliberately skipped for now

Planned work that is understood but not built yet is listed in [TODO.md](TODO.md).

This is the MVP's first slice. It skips, on purpose:

- Headless sessions driven from chat (`start`, `send`, `stop`, `status`, `logs`), a runner, and a queue.
- Repository creation. GitHub rulesets are partially covered: `aos github ruleset <owner/repo>` blocks
  force pushes and branch deletion with your own `gh` auth (the App's token cannot do that itself).
  Without the App configured, containers get no GitHub credentials and `gh` in the image is unauthenticated.
- Host metrics, ZeroClaw, Telegram and notifications.
- Deeper isolation and hardening: a read-only root filesystem, egress filtering and fresh per-session
  clones. Capabilities are already dropped (`--cap-drop ALL`). Three opt-ins exist today: `AOS_NETWORK`
  (one network, or several comma-separated) attaches sessions to your own networks instead of Docker's
  default bridge, which on Docker Desktop can reach services on the Mac's localhost; `AOS_CPUS` caps
  session CPUs; `AOS_MEMORY` caps memory and swap; `AOS_PIDS_LIMIT` raises the always-on process limit of
  4096 (`aos doctor` shows all of them).
- Multi-arch image publishing and CI; the image is built locally.

## Development

```sh
npm run build       # tsc to dist/
npm run typecheck   # src and tests
npm test            # node:test unit tests
```

`AOS_ROOT` points every command at another root, which keeps experiments away from `~/AgenticOS`.

### Adding an agent

1. Add `src/agents/<name>.ts` (copy the closest existing spec).
2. Add it to `AGENT_SPECS` in `src/agents.ts`.
3. Add its pin to `docker/agents.lock.json`.
4. Run `aos image build --agents=default,<name>`.
5. Verify the agent's state files, login file, first-run prompts and update check (the verification
   list in the planning notes), and fill `loginFiles` from what the login actually writes.
