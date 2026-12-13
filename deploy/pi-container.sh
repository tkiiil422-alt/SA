#!/usr/bin/env bash
# Launcher for one ticket's Pi worker: a fresh rootless Podman container per assignment.
#
# The runtime invokes this as `pi-container.sh <pi args...>` and supplies, per ticket:
#   PI_CODING_AGENT_DIR  stateDir/pi-config/<ticketId>   (holds models.json and mcp.json, already written)
#   SA_TICKET_TOKEN      this assignment's bearer token, valid for the gateway and the MCP endpoint
#   SA_MCP_URL           worker MCP endpoint URL
#   SA_GATEWAY_URL       model gateway URL
#
# The container is ephemeral (`--rm`), capped, and gets only the ticket's own workspace plus its Pi config directory.
set -euo pipefail

: "${PI_CODING_AGENT_DIR:?PI_CODING_AGENT_DIR is not set}"
: "${SA_TICKET_TOKEN:?SA_TICKET_TOKEN is not set}"

IMAGE="${SA_PI_IMAGE:-localhost/superagent-pi:1.5.0}"
WORKSPACE_ROOT="${SA_WORKSPACE_ROOT:-$HOME/superagent-workspaces}"
CPUS="${SA_PI_CPUS:-2}"
MEMORY="${SA_PI_MEMORY:-6g}"

# The runtime names the config directory after the ticket, so its basename is the ticket id.
TICKET_ID="$(basename "$PI_CODING_AGENT_DIR")"
# Workspaces hold a worker's files; keep them private to the operator even when an older run created them.
mkdir -p -m 700 "$WORKSPACE_ROOT"
chmod 700 "$WORKSPACE_ROOT"
WORKSPACE="$WORKSPACE_ROOT/$TICKET_ID"
mkdir -p -m 700 "$WORKSPACE"
chmod 700 "$WORKSPACE"

# Network: pasta gives the worker its own network namespace with internet access. Only the gateway and MCP ports are
# forwarded from the container's loopback to the host's (`-T`), so the 127.0.0.1 URLs in models.json / mcp.json keep
# working while every other host loopback service (admin console, control port, local proxies) stays unreachable.
# `--no-map-gw` stops the container from reaching the host through the gateway address. SA_PI_NETWORK overrides it.
port_of() {
  local rest="${1#*://}"
  rest="${rest%%/*}"
  local port="${rest##*:}"
  [[ "$port" =~ ^[0-9]+$ ]] || { echo "pi-container.sh: no port in $1" >&2; exit 2; }
  echo "$port"
}
: "${SA_GATEWAY_URL:?SA_GATEWAY_URL is not set}"
: "${SA_MCP_URL:?SA_MCP_URL is not set}"
GATEWAY_PORT="$(port_of "$SA_GATEWAY_URL")"
MCP_PORT="$(port_of "$SA_MCP_URL")"
# Web previews run inside the container and are reached from the host, the opposite direction of the gateway and MCP
# forwards. pasta's `-t 127.0.0.1/<port>` binds the host's loopback and forwards into the container, so a preview is
# reachable through the admin proxy but never from the LAN. SA_PREVIEW_PORTS is a comma list from the runtime; only
# integers in the allowed range are used, and SA_PI_NETWORK still overrides the whole network specification.
PASTA_OPTIONS="--no-map-gw,-T,$GATEWAY_PORT,-T,$MCP_PORT"
if [[ -n "${SA_EXTRA_MCP_PORTS:-}" ]]; then
  # 仅转发用户在 MCP 设置里显式启用给 Pi 的本机 HTTP/SSE 外部 MCP 端口（由 runtime 预先剔除受保护控制端口）
  IFS=',' read -r -a EXTRA_MCP_LIST <<< "$SA_EXTRA_MCP_PORTS"
  for extra_mcp_port in "${EXTRA_MCP_LIST[@]}"; do
    [[ "$extra_mcp_port" =~ ^[0-9]+$ ]] || continue
    (( extra_mcp_port >= 1024 && extra_mcp_port <= 65535 )) || continue
    PASTA_OPTIONS+=",-T,$extra_mcp_port"
  done
fi
PROXY_ENV=()
if [[ -n "${SA_PROXY_PORT:-}" && "${SA_PROXY_PORT}" =~ ^[0-9]+$ ]] && (( SA_PROXY_PORT >= 1 && SA_PROXY_PORT <= 65535 )); then
  # 仅按数据面端口转发宿主机代理（如 FlClash/Mihomo 7890），绝不转发 9090 控制端口，继续保持 --no-map-gw 隔离
  PASTA_OPTIONS+=",-T,$SA_PROXY_PORT"
fi
if [[ -n "${SA_PROXY_URL:-}" ]]; then
  NO_PROXY_VAL="${SA_NO_PROXY:-127.0.0.1,localhost,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,.local}"
  PROXY_ENV=(
    --env "HTTP_PROXY=$SA_PROXY_URL"
    --env "HTTPS_PROXY=$SA_PROXY_URL"
    --env "ALL_PROXY=$SA_PROXY_URL"
    --env "http_proxy=$SA_PROXY_URL"
    --env "https_proxy=$SA_PROXY_URL"
    --env "all_proxy=$SA_PROXY_URL"
    --env "NO_PROXY=$NO_PROXY_VAL"
    --env "no_proxy=$NO_PROXY_VAL"
  )
fi
PREVIEW_ENV=()
if [[ -n "${SA_PREVIEW_PORTS:-}" ]]; then
  PREVIEW_FORWARD=0
  IFS=',' read -r -a PREVIEW_LIST <<< "$SA_PREVIEW_PORTS"
  for preview_port in "${PREVIEW_LIST[@]}"; do
    [[ "$preview_port" =~ ^[0-9]+$ ]] || continue
    (( preview_port >= 1024 && preview_port <= 65535 )) || continue
    PASTA_OPTIONS+=",-t,127.0.0.1/$preview_port"
    PREVIEW_FORWARD=1
  done
  if (( PREVIEW_FORWARD == 1 )); then
    PREVIEW_ENV=(--env SA_PREVIEW_PORTS)
  fi
fi
NETWORK="${SA_PI_NETWORK:-pasta:$PASTA_OPTIONS}"

# Secrets granted to this ticket: the runtime exports each value and lists the names in SA_SECRET_NAMES. Only names that
# look like environment variables are forwarded; the value comes from this process's environment, never from a file.
SECRET_ENV=()
if [[ -n "${SA_SECRET_NAMES:-}" ]]; then
  IFS=',' read -r -a SECRET_LIST <<< "$SA_SECRET_NAMES"
  for secret_name in "${SECRET_LIST[@]}"; do
    [[ "$secret_name" =~ ^[A-Z][A-Z0-9_]{0,63}$ ]] || continue
    SECRET_ENV+=(--env "$secret_name")
  done
fi

# Development environment shared by all tickets:
#   /cache  download caches (npm, pnpm, yarn, bun, pip, uv, go, cargo, huggingface, playwright): fetched once, reused across tickets;
#   /opt/sa tools a ticket installs globally (npm -g, pnpm, uv tool, uv-installed Pythons, go install): still there for the next ticket.
# HOME is a tmpfs owned by the worker (`U`), so tools that write there work. SA_DEV_SHARED=0 turns the mounts off;
# SA_DEV_MIRRORS=0 keeps the official package registries instead of the mirrors.
DEV_ARGS=()
if [[ "${SA_DEV_SHARED:-1}" != "0" ]]; then
  CACHE_ROOT="${SA_CACHE_ROOT:-$HOME/superagent-cache}"
  TOOLS_ROOT="${SA_TOOLS_ROOT:-$HOME/superagent-tools}"
  mkdir -p \
    "$CACHE_ROOT/npm" "$CACHE_ROOT/pnpm-store" "$CACHE_ROOT/yarn" "$CACHE_ROOT/bun" \
    "$CACHE_ROOT/pip" "$CACHE_ROOT/uv" "$CACHE_ROOT/go-mod" "$CACHE_ROOT/go-build" \
    "$CACHE_ROOT/cargo" "$CACHE_ROOT/huggingface" "$CACHE_ROOT/playwright" \
    "$CACHE_ROOT/deno" "$CACHE_ROOT/gradle" \
    "$TOOLS_ROOT/bin" "$TOOLS_ROOT/npm/bin" "$TOOLS_ROOT/pnpm" "$TOOLS_ROOT/go/bin" \
    "$TOOLS_ROOT/pyuser/bin" "$TOOLS_ROOT/pipx" "$TOOLS_ROOT/cargo/bin" "$TOOLS_ROOT/rustup" \
    "$TOOLS_ROOT/bun/bin" "$TOOLS_ROOT/deno/bin" "$TOOLS_ROOT/yarn" "$TOOLS_ROOT/corepack" \
    "$TOOLS_ROOT/gem/bin" "$TOOLS_ROOT/composer/vendor/bin" "$TOOLS_ROOT/sdks" "$TOOLS_ROOT/venvs"

  SA_PATH="/opt/sa/bin:/opt/sa/npm/bin:/opt/sa/pnpm:/opt/sa/go/bin:/opt/sa/pyuser/bin:/opt/sa/cargo/bin:/opt/sa/bun/bin:/opt/sa/deno/bin:/opt/sa/gem/bin:/opt/sa/composer/vendor/bin"
  if [[ -d "$TOOLS_ROOT/sdks" ]]; then
    for sdk_bin in "$TOOLS_ROOT/sdks"/*/bin; do
      [[ -d "$sdk_bin" ]] || continue
      sdk_rel="${sdk_bin#"$TOOLS_ROOT/"}"
      SA_PATH+=":/opt/sa/$sdk_rel"
    done
  fi

  DEV_ARGS+=(
    --volume "$CACHE_ROOT:/cache:rw"
    --volume "$TOOLS_ROOT:/opt/sa:rw"
    --env PIP_CACHE_DIR=/cache/pip --env UV_CACHE_DIR=/cache/uv
    --env npm_config_cache=/cache/npm --env npm_config_store_dir=/cache/pnpm-store
    --env YARN_CACHE_FOLDER=/cache/yarn --env BUN_INSTALL_CACHE_DIR=/cache/bun
    --env GOMODCACHE=/cache/go-mod --env GOCACHE=/cache/go-build
    --env CARGO_HOME=/cache/cargo --env HF_HOME=/cache/huggingface
    --env DENO_DIR=/cache/deno --env GRADLE_USER_HOME=/cache/gradle
    --env UV_PYTHON_INSTALL_DIR=/opt/sa/python --env UV_TOOL_DIR=/opt/sa/uv-tools --env UV_TOOL_BIN_DIR=/opt/sa/bin
    --env npm_config_prefix=/opt/sa/npm --env PNPM_HOME=/opt/sa/pnpm --env GOPATH=/opt/sa/go --env GOBIN=/opt/sa/go/bin
    --env PYTHONUSERBASE=/opt/sa/pyuser --env PIPX_HOME=/opt/sa/pipx --env PIPX_BIN_DIR=/opt/sa/bin
    --env CARGO_INSTALL_ROOT=/opt/sa/cargo --env RUSTUP_HOME=/opt/sa/rustup
    --env BUN_INSTALL=/opt/sa/bun --env DENO_INSTALL_ROOT=/opt/sa/deno
    --env YARN_GLOBAL_FOLDER=/opt/sa/yarn --env COREPACK_HOME=/opt/sa/corepack
    --env GEM_HOME=/opt/sa/gem --env GEM_PATH=/opt/sa/gem --env COMPOSER_HOME=/opt/sa/composer
    --env NODE_PATH=/opt/sa/npm/lib/node_modules
    --env SA_SHARED_CACHE_DIR=/cache --env SA_SHARED_TOOLS_DIR=/opt/sa
    --env SA_SHARED_BIN_DIR=/opt/sa/bin --env SA_SHARED_SDK_DIR=/opt/sa/sdks --env SA_SHARED_VENVS_DIR=/opt/sa/venvs
    --env "PATH=${SA_PATH}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
  )

  # 仅当宿主机 /cache/playwright 实际放有浏览器时才覆写 PLAYWRIGHT_BROWSERS_PATH，避免把镜像内置 /opt/playwright 盖空
  PW_BIN=""
  if compgen -G "$CACHE_ROOT/playwright/chromium*" >/dev/null; then
    DEV_ARGS+=(--env PLAYWRIGHT_BROWSERS_PATH=/cache/playwright)
    for cand in \
      "$CACHE_ROOT/playwright"/chromium-*/chrome-linux64/chrome \
      "$CACHE_ROOT/playwright"/chromium-*/chrome-linux/chrome \
      "$CACHE_ROOT/playwright"/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell; do
      if [[ -f "$cand" ]]; then
        PW_BIN="/cache/playwright/${cand#"$CACHE_ROOT/playwright/"}"
        break
      fi
    done
  fi
  if [[ -n "$PW_BIN" ]]; then
    DEV_ARGS+=(
      --env "PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=$PW_BIN"
      --env "CHROME_PATH=$PW_BIN"
      --env "CHROMIUM_PATH=$PW_BIN"
      --env "PUPPETEER_EXECUTABLE_PATH=$PW_BIN"
      --env PUPPETEER_SKIP_DOWNLOAD=true
    )
  fi
fi
if [[ "${SA_DEV_MIRRORS:-1}" != "0" ]]; then
  DEV_ARGS+=(
    --env PIP_INDEX_URL=https://mirrors.aliyun.com/pypi/simple/
    --env UV_DEFAULT_INDEX=https://mirrors.aliyun.com/pypi/simple/
    --env npm_config_registry=https://registry.npmmirror.com
    --env GOPROXY=https://goproxy.cn,direct
  )
fi

# SSH connections: the runtime writes <pi-config>/ssh/{config,known_hosts,keys/<name>}. Before Pi starts, the entry
# script loads the keys into an ssh-agent started with an empty environment, deletes the key files, and puts the config
# in ~/.ssh. The key never travels in an environment variable: one passed that way stays readable in /proc/1/environ.
ENTRY=(pi)
SSH_ENV=()
if [[ -d "$PI_CODING_AGENT_DIR/ssh/keys" ]]; then
  SSH_ENV=(--env SSH_AUTH_SOCK=/tmp/ssh-agent.sock)
  # shellcheck disable=SC2016
  ENTRY=(sh -c '
    env -i PATH="$PATH" ssh-agent -a /tmp/ssh-agent.sock >/dev/null 2>&1
    for k in /pi-config/ssh/keys/*; do [ -f "$k" ] && ssh-add -q "$k" >/dev/null 2>&1; rm -f "$k"; done
    rmdir /pi-config/ssh/keys 2>/dev/null
    mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
    cp /pi-config/ssh/config "$HOME/.ssh/config" 2>/dev/null
    cp /pi-config/ssh/known_hosts "$HOME/.ssh/known_hosts" 2>/dev/null
    chmod 600 "$HOME/.ssh/"* 2>/dev/null
    exec pi "$@"' sa-entry)
fi

# "直接修改项目原件"模式：运行时把项目库里的 tree 目录放进 SA_PROJECT_DIR，这里把它挂到 /workspace/project（读写）。
# 只接受 SA_PROJECTS_ROOT 下 `p_<id>/tree` 形状的真实目录，防止任意宿主路径被挂进容器。
PROJECT_ARGS=()
if [[ -n "${SA_PROJECT_DIR:-}" ]]; then
  PROJECTS_ROOT="$(realpath -e "${SA_PROJECTS_ROOT:-$HOME/superagent-projects}")"
  PROJECT_DIR="$(realpath -e "$SA_PROJECT_DIR")" || { echo "pi-container.sh: project dir missing" >&2; exit 2; }
  [[ "$PROJECT_DIR" =~ ^"$PROJECTS_ROOT"/p_[A-Za-z0-9]{1,32}/tree$ ]] || { echo "pi-container.sh: refusing project dir $PROJECT_DIR" >&2; exit 2; }
  [[ -d "$PROJECT_DIR" && ! -L "$SA_PROJECT_DIR" ]] || { echo "pi-container.sh: project dir is not a directory" >&2; exit 2; }
  mkdir -p "$WORKSPACE/project"
  PROJECT_ARGS+=(--volume "$PROJECT_DIR:/workspace/project:rw")
fi

# "worktree 隔离分支"模式：`<workspace>/project/.git` 指向主仓 `p_<id>/tree/.git/worktrees/...`，
# 按同路径挂载主仓 `.git` 目录，使容器内 git status/diff/commit 正常工作，同时严格限定只允许白名单形状路径。
if [[ -n "${SA_WORKTREE_GIT_DIR:-}" ]]; then
  PROJECTS_ROOT="$(realpath -e "${SA_PROJECTS_ROOT:-$HOME/superagent-projects}")"
  WT_GIT_DIR="$(realpath -e "$SA_WORKTREE_GIT_DIR")" || { echo "pi-container.sh: worktree git dir missing" >&2; exit 2; }
  [[ "$WT_GIT_DIR" =~ ^"$PROJECTS_ROOT"/p_[A-Za-z0-9]{1,32}/tree/\.git$ ]] || { echo "pi-container.sh: refusing worktree git dir $WT_GIT_DIR" >&2; exit 2; }
  [[ -d "$WT_GIT_DIR" && ! -L "$SA_WORKTREE_GIT_DIR" ]] || { echo "pi-container.sh: worktree git dir is not a directory" >&2; exit 2; }
  PROJECT_ARGS+=(--volume "$WT_GIT_DIR:$WT_GIT_DIR:rw")
fi

# 宿主机自定义工作目录挂载（SA_CUSTOM_WORKDIR）：始终保留 /workspace 存放 inbox/output，
# 对自定义目录去除尾部斜杠、禁止冒号（防破坏 --volume 语法）、执行 realpath -e 与反软链接校验，
# 并拦截 $HOME 本身、SA_STATE_DIR 及其任意祖先/后代、敏感系统/凭据目录及 vault.* 后读写挂载至 /workspace/project。
if [[ -z "${SA_PROJECT_DIR:-}" && -n "${SA_CUSTOM_WORKDIR:-}" ]]; then
  while [[ "$SA_CUSTOM_WORKDIR" == */ && "$SA_CUSTOM_WORKDIR" != "/" ]]; do
    SA_CUSTOM_WORKDIR="${SA_CUSTOM_WORKDIR%/}"
  done
  [[ "$SA_CUSTOM_WORKDIR" != *:* ]] || { echo "pi-container.sh: refusing custom workdir containing colon" >&2; exit 2; }
  CUSTOM_DIR="$(realpath -e "$SA_CUSTOM_WORKDIR")" || { echo "pi-container.sh: custom workdir missing" >&2; exit 2; }
  [[ "$CUSTOM_DIR" != *:* ]] || { echo "pi-container.sh: refusing custom workdir containing colon" >&2; exit 2; }
  [[ -d "$CUSTOM_DIR" && ! -L "$SA_CUSTOM_WORKDIR" ]] || { echo "pi-container.sh: refusing symlink or non-directory custom workdir" >&2; exit 2; }
  case "$CUSTOM_DIR" in
    /|/etc|/etc/*|/proc|/proc/*|/sys|/sys/*|/dev|/dev/*|/boot|/boot/*)
      echo "pi-container.sh: refusing sensitive system dir $CUSTOM_DIR" >&2; exit 2 ;;
  esac
  HOME_REAL="$(realpath -e "$HOME" 2>/dev/null || realpath -m "$HOME")"
  if [[ -n "$HOME_REAL" && "$CUSTOM_DIR" == "$HOME_REAL" ]]; then
    echo "pi-container.sh: refusing home root dir $CUSTOM_DIR" >&2; exit 2
  fi
  if [[ -n "${SA_STATE_DIR:-}" ]]; then
    STATE_REAL="$(realpath -e "$SA_STATE_DIR" 2>/dev/null || realpath -m "$SA_STATE_DIR")"
    if [[ -n "$STATE_REAL" && ( "$CUSTOM_DIR" == "$STATE_REAL" || "$CUSTOM_DIR" == "$STATE_REAL"/* || "$STATE_REAL" == "$CUSTOM_DIR"/* ) ]]; then
      echo "pi-container.sh: refusing state dir or ancestor/descendant $CUSTOM_DIR" >&2; exit 2
    fi
  fi
  for sensitive_rel in ".ssh" ".gnupg" ".config/superagent" ".aws" ".kube"; do
    sensitive_abs="$(realpath -m "$HOME/$sensitive_rel")"
    if [[ "$CUSTOM_DIR" == "$sensitive_abs" || "$CUSTOM_DIR" == "$sensitive_abs"/* ]]; then
      echo "pi-container.sh: refusing sensitive dir $CUSTOM_DIR" >&2; exit 2
    fi
  done
  for vf in "$CUSTOM_DIR"/vault.*; do
    if [[ -e "$vf" && ! -d "$vf" ]]; then
      case "${vf##*/}" in
        vault.json|vault.key|vault.enc|vault.db|vault.sqlite|vault.sqlite3|vault.dat|vault.bin|vault.yml|vault.yaml|vault.toml|vault.env)
          echo "pi-container.sh: refusing vault directory $CUSTOM_DIR" >&2; exit 2 ;;
      esac
    fi
  done
  mkdir -p "$WORKSPACE/project"
  PROJECT_ARGS+=(--volume "$CUSTOM_DIR:/workspace/project:rw")
fi

exec podman run \
  --rm \
  --replace \
  --interactive \
  --name "sa-$TICKET_ID" \
  --userns=keep-id \
  --network="$NETWORK" \
  --cpus="$CPUS" \
  --memory="$MEMORY" \
  --pids-limit=512 \
  --security-opt=no-new-privileges \
  --read-only \
  --tmpfs /tmp:rw,size=1g \
  --tmpfs /home/node:rw,size=512m,U \
  "${DEV_ARGS[@]}" \
  --volume "$WORKSPACE:/workspace:rw" \
  "${PROJECT_ARGS[@]}" \
  --volume "$PI_CODING_AGENT_DIR:/pi-config:rw" \
  --workdir /workspace \
  --env PI_CODING_AGENT_DIR=/pi-config \
  --env PI_TELEMETRY=0 \
  --env PI_OFFLINE=1 \
  --env SA_TICKET_TOKEN \
  --env SA_MCP_URL \
  --env SA_GATEWAY_URL \
  ${SA_COLLAB_IDLE_TIMEOUT_MS:+--env SA_COLLAB_IDLE_TIMEOUT_MS} \
  "${SECRET_ENV[@]}" \
  "${PREVIEW_ENV[@]}" \
  "${PROXY_ENV[@]}" \
  "${SSH_ENV[@]}" \
  "$IMAGE" \
  "${ENTRY[@]}" \
  "$@"
