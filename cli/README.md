# Huddle CLI

Cross-platform Node CLI for Huddle. The CLI talks to the existing Huddle REST API; container management and firewall resolution therefore live in the gateway, not re-implemented in the command client.

## Installing

The packages are public, so you don't need a GitHub token or registry login.

```bash
npm install -g @infosupport/huddle-cli
```

## Starting Huddle

```bash
huddle init
```

Pulls `ghcr.io/infosupport/huddle:latest` and starts the container. Works with Docker, Podman and WSLc: the runtime is detected automatically (Docker first, then Podman, then WSLc), or pick one explicitly with `huddle init --runtime <docker|podman|wslc>` or the `HUDDLE_RUNTIME` env var. If you run `huddle` while Huddle isn't running, you automatically get a hint to run this command.

## Starting devcontainers

```bash
huddle                 # start a devcontainer in your default IDE (IntelliJ unless changed)
huddle ./project       # start for a specific directory
huddle --ide rider
huddle --ide webstorm
huddle --ide cli       # no IDE: work in a shell inside the container (prints the docker exec command)
huddle --ide vscode --name devcontainer-demo
huddle --ide vscode --mount ../docker-corpa=/workspaces/backend --mount ../frontend-real-estate-info=/workspaces/frontend --name corpa-dev
huddle fw list
huddle firewall list -i
```

`--mount <host>=<container>` mounts an additional folder, worktree-isolated like the main workspace, at the container path you choose. The left side is a host path (relative paths are resolved against the current directory); the right side must be an **absolute** container path. Repeatable — pass one per folder — and cannot be combined with `--workspace`/`--empty`. Two mounts may not target the same container path.

A `huddle.json` in the project folder holds the project's shared firewall rules. `huddle start` shows what it would change for the container and asks per change: apply, decline or later. `huddle project-rules [container]` asks again for a running container. See [docs/project-file.md](../docs/project-file.md).

`--workspace-root <path>` sets the absolute container path the IDE opens as its project root. It requires at least one `--mount`. Without it the root defaults to the deepest directory the mount targets share, so the example above opens `/workspaces` and shows `backend/` and `frontend/` inside it. Mount targets that share nothing fall back to `/workspaces`.

```bash
huddle --ide vscode \
  --mount ../ai-context-repo=/workspaces/ai \
  --mount ../backend-repo=/workspaces/backend \
  --mount ../frontend-repo=/workspaces/frontend \
  --workspace-root /workspaces --name corpa-dev
```

### Default IDE

Without `--ide`, `huddle` uses your default IDE, which is IntelliJ until you change it. 
The portal's start dialog preselects the same IDE. 
Change it on the portal's **Settings** page (*Devcontainer defaults*) or from the CLI:

```bash
huddle config set default-ide vscode   # vscode | rider | intellij | webstorm
huddle config get default-ide
huddle config unset default-ide        # back to IntelliJ
huddle config                          # show all settings
```

Both write `defaultIde` in `~/.huddle/config.json`; no restart needed.

Default API URL: `http://localhost:3000`. Override it with `--url` or `HUDDLE_URL`.

## Browsing host folders from the portal

Huddle's portal runs inside a container, so it cannot see your host by itself. `huddle init`
(and `huddle restart`) therefore also start the **host pipe** in the background: a small agent,
part of this CLI, that answers the gateway through files in `~/.huddle/pipe`. Through it every
host-path field in the portal gets a **Browse** button with a live folder tree of your host —
starting a devcontainer, the folder mappings, and the team-managed folders — and the portal can
drive allowlisted host tools such as Docker Sandboxes (`sbx`, argv only, never a shell). Starting a
devcontainer, Ctrl-click picks several folders at once and each becomes its own worktree.

```bash
huddle pipe status      # online/offline, pid, CLI version, available tools
huddle pipe start       # start in the background (replaces a running one)
huddle pipe stop
huddle pipe serve       # run in the foreground, for debugging
```

The agent logs to `~/.huddle/pipe/host.log`. Typing a path by hand keeps working when the pipe
is offline. The protocol is described in [docs/host-pipe.md](../docs/host-pipe.md).

## Experiments

An experiment is a complete Huddle version (CLI + all Docker images) tied to a single GitHub issue. Push a branch `experiment/<issue-number>-<description>` and the pipeline publishes everything under the tag `experiment-<issue-number>`, fully separated from the normal releases.

```bash
huddle init --experiment 123   # activate the experiment and run init
huddle experiment use 123      # same as above
huddle experiment status       # show the active channel and CLI version
huddle experiment reset        # back to the stable release
```

On activation the CLI stores the experiment in `~/.huddle/config.json`, reinstalls itself as `@infosupport/huddle-cli@experiment-123`, restarts itself, and then runs `huddle init` with the `experiment-123` Docker images. So the CLI and the images always run on exactly the same version.

The experiment stays active — including on the next `huddle init` — until you explicitly run `huddle experiment reset`. That removes the local experiment config, reinstalls the stable CLI, and from then on `huddle init` uses the `latest` images again.

## Development

```bash
npm install
npm run build
npm run install-global
```

Main flags:

```text
--ide <vscode|rider|intellij|webstorm|cli>
--workspace <path>
--mount <host>=<container>   (repeatable, container path must be absolute)
--workspace-root <path>      (container path the IDE opens; requires --mount)
--name <name>
--image <image>
--empty
--no-vscode-config
--apply-project-rules        (make the container's rules match huddle.json unasked, also applying changes declined before and removing rules it doesn't list; a rule two files want differently waits for you)
--decline-project-rules      (decline them all unasked; default: ask per change)
-i, --interactive
--container <name>
--status <requested|allow|deny>
```
