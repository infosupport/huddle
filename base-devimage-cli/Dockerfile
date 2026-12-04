# Bouwt lokaal op de gedeelde base-devimage (gebouwd door `huddle images build` of de gateway).
ARG BASE_IMAGE=localhost/huddle/base-devimage:latest
FROM ${BASE_IMAGE}

# Voor `--ide cli` hoeft er hier GEEN IDE-backend geïnstalleerd te worden: je werkt in een
# terminal in de container (`huddle start --ide cli` toont het `docker exec`-commando). Claude Code, Codex
# en Copilot CLI zitten al in base-devimage.

LABEL com.devcontainer.snapshot=true
LABEL com.devcontainer.source=base-devimage-cli
LABEL com.devcontainer.ide=cli

# Geen ENTRYPOINT/CMD override — huddle's spawn-flow zet die zelf.
