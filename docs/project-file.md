# The project file: `huddle.json`

A project can keep the firewall rules it needs in a `huddle.json` in its root. The file is in git, so the
whole team shares it and changes to it go through review. Huddle never applies it on its own: when the file
differs from what a devcontainer has, Huddle shows the changes and the user decides **per rule**.

## The file

```json
{
  "$schema": "https://raw.githubusercontent.com/infosupport/huddle/main/schemas/huddle.schema.json",
  "version": 1,
  "firewall": {
    "rules": [
      { "host": "registry.npmjs.org", "action": "allow", "reason": "npm install" },
      { "host": "*.githubusercontent.com", "action": "allow" },
      { "host": "api.github.com", "action": "allow", "paths": ["/repos/infosupport/*"] },
      { "host": "nexus.corp.local", "action": "allow", "tlsInspection": false },
      { "host": "telemetry.example.com", "action": "deny" }
    ]
  }
}
```

| Field | | Meaning |
|---|---|---|
| `host` | required | An exact host or a `*.domain` wildcard. No bare `*`, scheme, port or path. Each host at most once. |
| `action` | required | `allow` or `deny`. |
| `paths` | optional, only with `allow` | Only these paths are allowed. Any other path on the host is held as a request (path mode). A path is only applied together with its host's "only listed paths" change. |
| `tlsInspection` | optional | `false` turns TLS inspection off for the host. Not allowed together with `paths`. |
| `reason` | optional, ≤ 200 chars | Shown to whoever reviews the change. |

Validation is fail-closed: an unknown field in a rule, a bad host or a newer `version` makes the whole file
invalid. Nothing from an invalid file is offered, and the error names the rule. Unknown top-level sections are
skipped with a note, so a file written for a newer Huddle still works in an older one. Caps: 64 KiB, 500 rules,
50 paths per rule; a larger file, or a `huddle.json` that isn't a regular file, is shown as an error in the file too.
A UTF-8 byte order mark at the start (as Windows PowerShell 5.1 writes one) is fine.
[`schemas/huddle.schema.json`](../schemas/huddle.schema.json) gives editors autocompletion.

`firewall.rules` is the complete list of the container's rules. Without it (no `firewall`, or a `firewall`
without `rules`) the file says nothing about the firewall: nothing is compared and nothing is offered for removal.
With it, even `"rules": []`, every rule of the container that isn't listed is offered for removal, so an empty
list is how a team says "no rules". `null` is not a list and makes the file invalid, as does `"firewall": null`.

Applied rules are ordinary rules **for that one devcontainer** (scope = its name). They're marked `huddle.json`
in the firewall lists. Other containers and global rules are never touched.

## What the user sees

Huddle compares the file with **all** of the container's own rules **right now**, both ways, one item per host and
per path. Anything that isn't exactly the same is shown, however it came to differ:

- **`+` add**: in the file, and the container has no rule for it (or only a pending request).
- **`~` change**: the container has the rule with other settings, e.g. `deny → allow`.
- **`−` remove**: the container has a rule the file doesn't (only when a file has `firewall.rules`). One that came from the file says *removed from
  huddle.json*; any other (added by hand, or by Huddle) is tagged **not from huddle.json**, so the user can remove
  it to match the shared file or keep it. Pending requests aren't rules and aren't offered. While a mounted
  folder's file can't be read, nothing is offered for removal (that file may have it).

A path change needs its host in path mode, so it can only be applied together with the host's *only listed paths*
change; removing that host also removes the file's path rules for it. Each change shows the `reason`, and who changed it in git: `author · commit · message · when`, or **not committed
yet**. A removal is *not committed yet* whenever the file has uncommitted edits (a removed line leaves nothing to
blame, so it can't be told apart from them), and the file's header then says *edits not committed yet* next to its
last commit. Risky changes are flagged with ⚠ (wildcard allow, TLS inspection off, deny → allow, removing a block). A
rule that a firewall group or the team rules folder manages is shown, but the file can't change it. When two
mounted folders' files disagree on a rule, both are shown and only one can be applied.

The user picks per change:

| | Asked again? |
|---|---|
| **Apply** | No, while the container matches the file. Whenever it differs again, it is shown again. |
| **Decline** | Only when that rule changes (in the file, or for a removal, in the container). Listed under *Declined*, where it can still be applied. |
| **Later** (anything left untouched) | Yes: at every start and on the container page, without blocking anything. |

Nothing is pre-selected. Only a Decline of that exact rule hides it; an earlier Apply never does. Declining a
removal keeps the rule.

## Where

- **Start dialog** (portal): once the folder and name are set, a *Project rules* section lists the changes, with
  *Select all* / *Deselect all*. The Start button sums up the choices (`Start (2 apply · 1 decline · 3 later)`).
  The gateway applies them before the container starts, so its first request already has them. If the container
  can't be created after all, the rules and decisions are put back as they were (`project-rules:rollback` in the
  audit log).
- **Container page**, firewall tab: *Project rules* with Waiting / Declined / Applied, *Check now* (e.g. after a
  `git pull`) and *Save choices*.
- **CLI**: `huddle start` lists the changes and asks `[A]pply all / [D]ecline all / [L]ater / [r] one by one`.
  `--apply-project-rules` (make the rules match the file: apply every change, removals of the user's own rules
  and changes declined before included) / `--decline-project-rules` skip the question. Without a terminal,
  everything stays Later. A rule that two files want differently is never applied by *apply all* or the flag: it
  stays Later and the CLI says so; pick one side one by one. Two files that agree on a rule both apply it. `huddle project-rules [container]` reviews a running container again.

## How it works

- The gateway can't see project folders, so the host agent reads the file: host-pipe op `project.file { cwd }`
  ([host-pipe.md](host-pipe.md)). Only `<cwd>/huddle.json` is read: a regular file (no link), at most 64 KiB, in a
  folder checked like `tool.run`'s `cwd`. For the commit info the agent runs git itself, with fixed arguments only
  (`rev-parse`, `log -1`, `blame --porcelain` on `huddle.json`). No git or no repo: no commit info, everything else
  works the same. The folder may be one a devcontainer could write to (a folder that isn't a repo is mounted as
  is), so nothing in its repo config may run: git blames only the committed file (`blame --no-textconv HEAD`, no
  clean filter, no fsmonitor, no signature checks, no network) and the agent matches the uncommitted lines
  itself.
- A decision is sent back with the hash of the file the user saw. The gateway **re-reads and re-compares** the
  file, and only applies changes it computed itself. Rule content from the client is never used. If the file
  changed in between, it refuses with `409 file_changed` and the client shows the new list. If the agent can't read the file
  anymore, it refuses with `503 unavailable`; the client checks again, and a start then goes ahead without that
  file.
- Decisions are kept per container, folder and rule (`project_rule_decisions`), with the rule's settings
  (fingerprint) and its commit. Like the container's rules, they outlive a removed container.
- Every applied change goes to the audit log as `project-rules:apply`, with the file and commit.

API: `POST /api/project-rules/check { container, folders }` and
`POST /api/project-rules/decide { container, files: [{ folder, hash, decisions: { <changeId>: "apply" | "decline" | "later" } }] }`.
`POST /api/docker/start` takes the same `files` as `projectRules`.

Not (yet): sandboxes (sbx/fbk), other sections than `firewall`, and exporting a container's rules as a `huddle.json`.
