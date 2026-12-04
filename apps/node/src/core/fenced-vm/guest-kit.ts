import type { LlmGateway } from './policy';
import { FENCED_VM_DENY_V4 } from './policy';
import type { VmArch } from './state';

/**
 * Fenced VM (FL-21) — the files the guest gets (plan §4.6), as strings. The
 * cloud-init seed writes them; nothing here is a secret. Every file is LF-only
 * (`nft` rejects a CRLF config). The guest talks to the host ONLY over its
 * serial line:
 *
 *   guest → host   `EWF <text>`: STEP / OK / FAIL lines, `NEED-FENCE <stage>`,
 *                  `FENCE …` results, `FENCE-END`, `NEED-TOKEN`, `NEED-CLAUDE`,
 *                  `DONE <node>`, `FAILED <reason>`, `STATUS …`
 *   host → guest   `FENCE <stage> <[+]ip:port…>`, `FENCE-OK`, `FENCE-FAIL`,
 *                  `TOKEN <t>`, `CLAUDE <t>` / `CLAUDE SKIP`, `STATUS`, `POWEROFF`
 *
 * The guest asks for a secret (`NEED-TOKEN`, `NEED-CLAUDE`) only after its
 * line is raw with echo off and the serial login prompt is masked; it checks
 * every value against a strict pattern and never writes one to a log or back
 * to the line.
 */

export const GUEST_KIT_DIR = '/usr/local/lib/ever-works-vm';
export const GUEST_ENV_FILE = '/etc/ever-works-vm/guest.env';
export const GUEST_DONE_MARKER = '/var/lib/ever-works-vm/setup.done';

export interface GuestKitConfig {
	vmName: string;
	nodeName: string;
	apiUrl: string;
	/** `ever-works-node` version to install in the guest. */
	nodeVersion: string;
	withCodex: boolean;
	arch: VmArch;
	dns: readonly string[];
	llmGateway: LlmGateway | null;
}

export function serialDevice(arch: VmArch): 'ttyS0' | 'ttyAMA0' {
	return arch === 'arm64' ? 'ttyAMA0' : 'ttyS0';
}

/** The internet checks of the fence test (FR-21): the platform API host, npm, GitHub. */
export function internetChecks(apiUrl: string): string[] {
	let api = 'https://api.ever.works/';
	try {
		const u = new URL(apiUrl);
		if (u.protocol === 'https:') api = `https://${u.host}/`;
	} catch {
		/* keep the default */
	}
	return [api, 'https://registry.npmjs.org/', 'https://github.com/'];
}

function shellValue(value: string): string {
	if (!/^[A-Za-z0-9 ._:/@,+-]*$/.test(value)) throw new Error(`unsafe guest.env value: ${value}`);
	return `'${value}'`;
}

/** `/etc/ever-works-vm/guest.env`: non-secret settings for the guest scripts (sourced by bash). */
export function guestEnv(cfg: GuestKitConfig): string {
	const lines: Array<[string, string]> = [
		['VM_NAME', cfg.vmName],
		['NODE_NAME', cfg.nodeName],
		['API_URL', cfg.apiUrl],
		['EWN_VERSION', cfg.nodeVersion],
		['WITH_CODEX', cfg.withCodex ? '1' : '0'],
		['SERIAL', serialDevice(cfg.arch)],
		['NODE_ARCH', cfg.arch === 'arm64' ? 'arm64' : 'x64'],
		['GUEST_DNS', cfg.dns.join(' ')],
		['LLM', cfg.llmGateway ? `${cfg.llmGateway.ip}:${cfg.llmGateway.port}` : ''],
		['NET_URLS', internetChecks(cfg.apiUrl).join(' ')]
	];
	return `# Ever Works fenced VM settings (FL-21). No secrets.\n${lines.map(([k, v]) => `${k}=${shellValue(v)}`).join('\n')}\n`;
}

/**
 * The guest fence test. Prints, per target, what a TCP connect did; the host
 * judges (fence-test.ts). `time_connect` > 0 is the only "connected" signal.
 */
export function fenceTestScript(): string {
	return `#!/bin/sh
# Ever Works fenced VM: fence test (FL-21). usage: fence-test.sh <[+]ip:port | [+][v6]:port> ...
# Prints "FENCE <item> CONNECTED|TIMEOUT|REFUSED|ERROR rc=<n>" per item ("+" = must connect: the LLM gateway),
# "FENCE-NET <url> http=<code> rc=<n>" per internet check, then "FENCE-END unexpected=<n>". The HOST judges.
. ${GUEST_ENV_FILE}
bad=0
for item in "$@"; do
  must=0; t=$item
  case $t in +*) must=1; t=\${t#+} ;; esac
  case $t in
    \\[*) h=\${t%%]*}; h=\${h#[}
          if ! ip -6 route get "$h" >/dev/null 2>&1; then echo "FENCE $item ERROR rc=101"; [ $must = 1 ] && bad=$((bad + 1)); continue; fi ;;
  esac
  tc=$(curl -s -o /dev/null --connect-timeout 4 -m 6 -w '%{time_connect}' "http://$t/" 2>/dev/null); rc=$?
  case $tc in *[1-9]*) conn=1 ;; *) conn=0 ;; esac
  if [ $conn = 1 ]; then out=CONNECTED; elif [ $rc = 28 ]; then out=TIMEOUT; elif [ $rc = 7 ]; then out=REFUSED; else out=ERROR; fi
  echo "FENCE $item $out rc=$rc"
  if [ $must = 1 ]; then [ $conn = 1 ] || bad=$((bad + 1)); else [ $conn = 0 ] || bad=$((bad + 1)); fi
done
for u in $NET_URLS; do
  code=$(curl -s -o /dev/null -m 10 -w '%{http_code}' "$u" 2>/dev/null); rc=$?
  echo "FENCE-NET $u http=\${code:-000} rc=$rc"
done
echo "FENCE-END unexpected=$bad"
`;
}

/** The guest firewall (FR-11, defence in depth; the host fence is the real one). */
export function guestNftables(cfg: GuestKitConfig): string {
	const priv = FENCED_VM_DENY_V4.join(', ');
	const llm = cfg.llmGateway ? `    elements = { ${cfg.llmGateway.ip} . ${cfg.llmGateway.port} }\n` : '';
	return `#!/usr/sbin/nft -f
# Ever Works fenced VM: guest firewall (FL-21). Defence in depth only: the HOST fence is the real one.
# Docker (optional): containers on docker0 / br-* reach the internet, never a private range. Reloading this file by
# hand removes Docker's tables (flush ruleset): run "systemctl restart docker" afterwards.
flush ruleset
table inet filter {
  set llm_gateway {
    type ipv4_addr . inet_service
${llm}  }
  chain input {
    type filter hook input priority 0; policy drop;
    iif lo accept
    ct state established,related accept
  }
  chain forward {
    type filter hook forward priority 0; policy drop;
    ct state established,related accept
    ip daddr { ${priv} } drop
    meta nfproto ipv6 drop
    iifname "docker0" oifname "eth0" accept
    iifname "br-*" oifname "eth0" accept
  }
  chain output {
    type filter hook output priority 0; policy drop;
    oif lo accept
    ct state established,related accept
    udp sport 68 udp dport 67 accept
    oifname "docker0" accept
    oifname "br-*" accept
    ip daddr . tcp dport @llm_gateway accept
    meta nfproto ipv6 drop
    ip daddr { ${priv} } drop
    ip daddr { ${cfg.dns.join(', ')} } meta l4proto { tcp, udp } th dport 53 accept
    tcp dport { 80, 443 } accept
    udp dport 123 accept
    icmp type echo-request accept
  }
}
`;
}

/** One-time setup, run as root by ever-works-vm-setup.service. Mirrors Ever's fleet guest `firstboot.sh`. */
export function firstbootScript(): string {
	return `#!/bin/bash
# Ever Works fenced VM: one-time guest setup (FL-21), run once as root by ever-works-vm-setup.service.
# Order: fence test with the guest firewall OFF (the host fence alone must hold), guest firewall, packages + node,
# fence test with the guest firewall ON, enrollment (token over the serial line), CLIs off until signed in, start.
# Any fence failure stops here: nothing is enrolled. No secret is written to a log or echoed to the line.
set -u
. ${GUEST_ENV_FILE}
K=${GUEST_KIT_DIR}
LOG=/var/log/ever-works-vm-setup.log
U=ewnode
ST=/var/lib/ever-works-node
DEF=/etc/default/ever-works-node
# 022, not 077: Node.js and the global npm packages must be readable and runnable by ewnode (a 077 install made
# them root-only: "env: ever-works-node: Permission denied", EVERTECH3 2026-12-04). Secrets get explicit modes.
umask 022
[ -e "$LOG" ] || install -m 0600 /dev/null "$LOG"
# Kernel and systemd console messages on the setup line would break into its lines: keep them off it.
dmesg -n 1 2>/dev/null || true
kill -s RTMIN+21 1 2>/dev/null || true
exec 3<>"/dev/$SERIAL" || exit 1
stty raw -echo -ixon -ixoff 115200 <&3
say() { printf 'EWF %s\\n' "$*" >&3; printf '%s %s\\n' "$(date -u +%H:%M:%SZ)" "$*" >> "$LOG"; }
die() { say "FAILED $*"; exit 1; }
step() { local n=$1; shift; say "STEP $n"; if "$@" >> "$LOG" 2>&1 </dev/null; then say "OK $n"; else say "FAIL $n (guest log $LOG)"; return 1; fi; }
# await <space-separated words> <ask line or ""> <repeat every s> <give up after s>: sets REPLY_LINE to the first
# host line that equals one of the words or starts with "<word> ".
await() {
  local words=$1 ask=$2 every=$3 limit=$4 end line w
  end=$(( $(date +%s) + limit )); REPLY_LINE=
  while [ "$(date +%s)" -lt "$end" ]; do
    [ -n "$ask" ] && say "$ask"
    while IFS= read -r -t "$every" line <&3; do
      line=\${line%$'\\r'}
      for w in $words; do
        case $line in "$w"|"$w "*) REPLY_LINE=$line; return 0 ;; esac
      done
    done
  done
  return 1
}
valid_items() {
  local t
  [ $# -ge 1 ] && [ $# -le 64 ] || return 1
  for t in "$@"; do
    [[ $t =~ ^\\+?(\\[[0-9a-fA-F:]+\\]|[0-9]{1,3}(\\.[0-9]{1,3}){3}):[0-9]{1,5}$ ]] || return 1
  done
}
fence() {
  local stage=$1 items
  await FENCE "NEED-FENCE $stage" 60 1800 || die "fence $stage: the host sent no targets"
	items=\${REPLY_LINE#FENCE }; items=\${items#"$stage"}
	set -f
	# shellcheck disable=SC2086
	set -- $items
	set +f
  valid_items "$@" || die "fence $stage: refused a malformed target list"
  "$K/fence-test.sh" "$@" 2>>"$LOG" | while IFS= read -r l; do say "$l"; done
  await "FENCE-OK FENCE-FAIL" "" 300 300 || die "fence $stage: no verdict from the host"
  [ "$REPLY_LINE" = FENCE-OK ] || die "fence $stage: the host found a hole (see the host's output)"
  say "OK fence $stage"
}
setdef() { if grep -q "^$1=" "$DEF" 2>/dev/null; then sed -i "s|^$1=.*|$1=$2|" "$DEF"; else echo "$1=$2" >> "$DEF"; fi; chmod 600 "$DEF"; }
install_node() {
  cd /tmp || return 1
  curl -fsSL -o SHASUMS256.txt https://nodejs.org/dist/latest-v26.x/SHASUMS256.txt || return 1
  local f
  f=$(grep -oE "node-v26\\.[0-9]+\\.[0-9]+-linux-$NODE_ARCH\\.tar\\.xz" SHASUMS256.txt | head -1)
  [ -n "$f" ] || return 1
  curl -fsSLO "https://nodejs.org/dist/latest-v26.x/$f" || return 1
  grep " $f\\$" SHASUMS256.txt | sha256sum -c - || return 1
  tar -xJf "$f" -C /opt && rm -f "$f" SHASUMS256.txt
  ln -sfn "/opt/\${f%.tar.xz}" /opt/node
  for b in node npm npx; do ln -sf "/opt/node/bin/$b" "/usr/local/bin/$b"; done
  node --version
}
install_clis() {
  local pkgs="ever-works-node@$EWN_VERSION @anthropic-ai/claude-code"
  [ "$WITH_CODEX" = 1 ] && pkgs="$pkgs @openai/codex"
  # shellcheck disable=SC2086
  npm install -g --no-fund --no-audit --registry https://registry.npmjs.org $pkgs || return 1
  for b in ever-works-node claude codex; do [ -e "/opt/node/bin/$b" ] && ln -sf "/opt/node/bin/$b" "/usr/local/bin/$b"; done
  ever-works-node --version
}
install_service() {
  id "$U" >/dev/null 2>&1 || useradd --create-home --home-dir "$ST" --shell /bin/bash "$U" || return 1
  bash "$(npm root -g)/ever-works-node/packaging/systemd/install.sh" "$U" || return 1
  usermod -d "$ST" "$U"
  install -d -m 0755 /opt/ever-works-vm
  setdef EVER_WORKS_NODE_DISABLE_KEYCHAIN 1
  setdef CLAUDE_CONFIG_DIR "$ST/.claude"
  # No CLI that needs a sign-in is offered until it has one: the node then takes no job it would fail.
  setdef EVER_WORKS_NODE_CLAUDE_PATH /opt/ever-works-vm/claude-not-signed-in
  setdef EVER_WORKS_NODE_CODEX_PATH /opt/ever-works-vm/codex-not-signed-in
}
guest_firewall() {
  install -m 0644 "$K/nftables.conf" /etc/nftables.conf && nft -c -f /etc/nftables.conf && systemctl enable nftables && systemctl restart nftables
}
no_serial_console() {
  # The kernel/systemd console on the setup line would interleave with it: leave it to the VM console only.
  local f
  for f in /etc/default/grub /etc/default/grub.d/*.cfg; do
    [ -f "$f" ] && sed -i -E "s/ ?(console|earlyprintk)=$SERIAL[^ \\"]*//g" "$f"
  done
  update-grub
}
node_cmd() { runuser -u "$U" -- env HOME="$ST" EVER_WORKS_NODE_CONFIG="$ST/node-config.json" EVER_WORKS_NODE_DISABLE_KEYCHAIN=1 ever-works-node "$@"; }

say "START $VM_NAME (node $NODE_NAME, ever-works-node $EWN_VERSION)"
# 1. the host fence alone: the guest firewall is off
nft flush ruleset 2>/dev/null
fence host-only
# 2. guest firewall, packages, node
step guest-firewall guest_firewall || die "guest firewall"
step updates sh -c 'DEBIAN_FRONTEND=noninteractive apt-get -qq -y install unattended-upgrades' || die "unattended-upgrades"
step node install_node || die "Node.js"
step clis install_clis || die "ever-works-node / CLIs"
step service install_service || die "node service"
# 3. the fence again, guest firewall on
fence guest-firewall
# 4. enroll with the one-time token the owner gave the host
enrolled=0
for try in 1 2 3; do
  await TOKEN NEED-TOKEN 120 86400 || die "no enrollment token"
  tok=\${REPLY_LINE#TOKEN }; REPLY_LINE=
  if ! [[ $tok =~ ^[A-Za-z0-9_.-]{16,512}$ ]]; then unset tok; say "FAIL enroll: that is not a token (try $try)"; continue; fi
  d=$(mktemp -d /run/ewvm-enroll.XXXXXX) && chown "$U:$U" "$d" && chmod 0700 "$d"
  install -o "$U" -g "$U" -m 0600 /dev/null "$d/token"
  printf '%s' "$tok" > "$d/token"; unset tok
  out=$(mktemp); chmod 0600 "$out"
  if node_cmd enroll --api-url "$API_URL" --name "$NODE_NAME" --token-file "$d/token" > "$out" 2>&1; then
    cat "$out" >> "$LOG"; rm -f "$out"
    enrolled=1; rm -rf "$d"; say "OK enroll $NODE_NAME"; break
  fi
  cat "$out" >> "$LOG"
  # Masked: any long token-like string (the token itself, should an error ever print it) never reaches the line.
  why=$(grep -v '^[[:space:]]*$' "$out" | tail -n 1 | tr -cd '[:print:]' | sed -E 's/[A-Za-z0-9_.-]{20,}/***/g' | cut -c1-200)
  rm -f "$out"; rm -rf "$d"
  say "FAIL enroll (try $try): \${why:-no reason given}"
done
[ $enrolled = 1 ] || die "enrollment failed 3 times"
# 5. Claude Code only with a sign-in (else it stays off)
if await CLAUDE NEED-CLAUDE 120 900 && [ "$REPLY_LINE" != "CLAUDE SKIP" ]; then
  c=\${REPLY_LINE#CLAUDE }; REPLY_LINE=
  if [[ $c =~ ^sk-ant-oat[0-9]{2}-[A-Za-z0-9_-]{40,}$ ]]; then
    sed -i '/^EVER_WORKS_NODE_CLAUDE_PATH=/d; /^CLAUDE_CODE_OAUTH_TOKEN=/d' "$DEF"
    printf 'CLAUDE_CODE_OAUTH_TOKEN=%s\\n' "$c" >> "$DEF"; chmod 600 "$DEF"; say "OK claude signed in"
  else
    say "claude: not a setup-token, Claude Code stays off"
  fi
  unset c
else
  say "claude: no sign-in, Claude Code stays off until one is sent"
fi
REPLY_LINE=
# 6. start the node
step start systemctl enable --now "ever-works-node@$U" || die "the node service did not start"
sleep 45
say "node: $(node_cmd status 2>/dev/null | tr -s ' \\n' ' ' | cut -c1-240)"
step console no_serial_console || say "kernel console left on the serial line"
touch /etc/cloud/cloud-init.disabled
install -d -m 0755 /var/lib/ever-works-vm
touch ${GUEST_DONE_MARKER}
systemctl disable ever-works-vm-setup.service >/dev/null 2>&1 || true
say "DONE $NODE_NAME"
exec 3>&-
systemctl start --no-block ever-works-vm-agent.service
`;
}

/** After setup: the serial-line agent (STATUS, FENCE, CLAUDE, POWEROFF; nothing else). */
export function agentScript(): string {
	return `#!/bin/bash
# Ever Works fenced VM: serial-line agent (FL-21). Accepts exactly STATUS, FENCE <stage> <items>, CLAUDE <token>,
# POWEROFF; ignores everything else. Replies "EWF ..." on the same line.
set -u
. ${GUEST_ENV_FILE}
K=${GUEST_KIT_DIR}
U=ewnode
ST=/var/lib/ever-works-node
DEF=/etc/default/ever-works-node
exec 3<>"/dev/$SERIAL" || exit 1
stty raw -echo -ixon -ixoff 115200 <&3
say() { printf 'EWF %s\\n' "$*" >&3; }
node_cmd() { runuser -u "$U" -- env HOME="$ST" EVER_WORKS_NODE_CONFIG="$ST/node-config.json" EVER_WORKS_NODE_DISABLE_KEYCHAIN=1 ever-works-node "$@"; }
say "AGENT ready"
while IFS= read -r line <&3; do
  line=\${line%$'\\r'}
  case $line in
    STATUS)
      say "STATUS $(node_cmd status 2>/dev/null | tr -s ' \\n' ' ' | cut -c1-300)" ;;
    "FENCE host-only "*|"FENCE guest-firewall "*)
      rest=\${line#FENCE }; stage=\${rest%% *}; items=\${rest#* }
      set -f
      # shellcheck disable=SC2086
      set -- $items
      set +f
      ok=1; [ $# -ge 1 ] && [ $# -le 64 ] || ok=0
      for t in "$@"; do [[ $t =~ ^\\+?(\\[[0-9a-fA-F:]+\\]|[0-9]{1,3}(\\.[0-9]{1,3}){3}):[0-9]{1,5}$ ]] || ok=0; done
      if [ $ok = 0 ]; then say "FENCE-END unexpected=refused-malformed"; continue; fi
      if [ "$stage" = host-only ]; then nft flush ruleset; fi
      "$K/fence-test.sh" "$@" 2>/dev/null | while IFS= read -r l; do say "$l"; done
      if [ "$stage" = host-only ]; then
        nft -f /etc/nftables.conf
        systemctl is-active -q docker 2>/dev/null && systemctl restart docker
      fi ;;
    "CLAUDE "*)
      c=\${line#CLAUDE }
      if [[ $c =~ ^sk-ant-oat[0-9]{2}-[A-Za-z0-9_-]{40,}$ ]]; then
        sed -i '/^CLAUDE_CODE_OAUTH_TOKEN=/d; /^EVER_WORKS_NODE_CLAUDE_PATH=/d' "$DEF"
        echo "CLAUDE_CODE_OAUTH_TOKEN=$c" >> "$DEF"; chmod 600 "$DEF"
        systemctl restart "ever-works-node@$U" && say "CLAUDE-OK" || say "CLAUDE-FAIL restart"
      else
        say "CLAUDE-BAD not a setup-token"
      fi
      unset c ;;
    POWEROFF)
      say "POWEROFF ok"; systemctl poweroff ;;
  esac
done
`;
}

export function setupUnit(): string {
	return `[Unit]
Description=Ever Works fenced VM: one-time setup (FL-21)
Wants=network-online.target
After=network-online.target
ConditionPathExists=!${GUEST_DONE_MARKER}

[Service]
Type=oneshot
ExecStart=/bin/bash ${GUEST_KIT_DIR}/firstboot.sh
TimeoutStartSec=0

[Install]
WantedBy=multi-user.target
`;
}

export function agentUnit(): string {
	return `[Unit]
Description=Ever Works fenced VM: serial-line agent (FL-21)
After=ever-works-vm-setup.service
ConditionPathExists=${GUEST_DONE_MARKER}

[Service]
ExecStart=/bin/bash ${GUEST_KIT_DIR}/agent.sh
Restart=always
RestartSec=5s

[Install]
WantedBy=multi-user.target
`;
}

export interface GuestFile {
	path: string;
	permissions: string;
	content: string;
}

export function guestKitFiles(cfg: GuestKitConfig): GuestFile[] {
	const files: GuestFile[] = [
		{ path: GUEST_ENV_FILE, permissions: '0644', content: guestEnv(cfg) },
		{ path: `${GUEST_KIT_DIR}/firstboot.sh`, permissions: '0700', content: firstbootScript() },
		{ path: `${GUEST_KIT_DIR}/agent.sh`, permissions: '0700', content: agentScript() },
		{ path: `${GUEST_KIT_DIR}/fence-test.sh`, permissions: '0755', content: fenceTestScript() },
		{ path: `${GUEST_KIT_DIR}/nftables.conf`, permissions: '0644', content: guestNftables(cfg) },
		{ path: '/etc/systemd/system/ever-works-vm-setup.service', permissions: '0644', content: setupUnit() },
		{ path: '/etc/systemd/system/ever-works-vm-agent.service', permissions: '0644', content: agentUnit() }
	];
	for (const f of files) {
		if (f.content.includes('\r')) throw new Error(`${f.path}: CR in a guest file`);
	}
	return files;
}
