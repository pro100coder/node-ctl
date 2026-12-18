#!/usr/bin/env bats
# scripts/libvirt.sh, piped to bash as node-ctl pipes it over ssh, against fake virsh, sudo (lvs, lvcreate,
# lvextend, lvremove) and cloud-localds that keep the host's state as files under $HV.

bats_require_minimum_version 1.5.0 # run --separate-stderr

setup() {
  export HV="$BATS_TEST_TMPDIR/hv" HV_LOG="$BATS_TEST_TMPDIR/hv.log" NODE_CTL_SEEDS="$BATS_TEST_TMPDIR/seeds"
  mkdir -p "$HV/dom" "$HV/lv" "$NODE_CTL_SEEDS" "$BATS_TEST_TMPDIR/bin"
  : >"$HV_LOG"
  echo "vms 3.50" >"$HV/lv/noble" # the base image: pool, size in GB
  echo " 340.00" >"$HV/lv/vms"
  echo " 100.00" >"$HV/lv/root" # the host's own root: no pool
  local bin=$BATS_TEST_TMPDIR/bin
  # domains are files holding their state (HV_DEAF: a guest that ignores ACPI); define records the XML, every call its argv
  cat >"$bin/virsh" <<'EOF'
#!/usr/bin/env bash
echo "virsh $*" >>"$HV_LOG"
[ -z "${HV_DOWN:-}" ] || { echo "error: failed to connect to the hypervisor" >&2; exit 1; }
d=$HV/dom/${2:-}
case $1 in
  domstate) [ -f "$d" ] || exit 1; cat "$d"; echo ;;
  define) [ "${HV_FAIL:-}" != define ] || exit 1; n=$(sed -n 's:.*<name>\(.*\)</name>.*:\1:p' "$2"); cp "$2" "$HV/$n.xml"; echo "shut off" >"$HV/dom/$n" ;;
  start) echo running >"$d" ;;
  shutdown) [ -n "${HV_DEAF:-}" ] || echo "shut off" >"$d" ;;
  destroy) echo "shut off" >"$d" ;;
  event) [ -n "${HV_DEAF:-}" ] || echo "event 'reboot' for domain '$2'"; echo "events received: 1" ;;
  net-info) [ "${HV_FAIL:-}" != net ] || { echo "error: Network not found" >&2; exit 1; } ;;
  undefine) rm "$d" ;;
  list) ls "$HV/dom"; echo ;;
  dominfo) echo "Max memory:     4194304 KiB" ;;
  domifaddr) printf ' Name   MAC address   Protocol   Address\n---\n vnet0  52:54:00:aa  ipv4  192.168.122.40/24\n' ;;
  domblklist) printf ' Target   Source\n---\n vda   /dev/vg0/%s\n sda   %s/%s.iso\n' "$2" "$NODE_CTL_SEEDS" "$2" ;;
esac
EOF
  # LVs are files "<pool> <size>": lvs answers from them, the others change them
  cat >"$bin/sudo" <<'EOF'
#!/usr/bin/env bash
[ "$1" = -n ] && shift
echo "sudo $*" >>"$HV_LOG"
lv() { echo "$HV/lv/${1#*/}"; }
last=${!#}
case $1 in
  lvs) f=$(lv "$last"); [ -f "$f" ] || exit 5
       case "$*" in *pool_lv*) echo "  $(cut -d' ' -f1 "$f")" ;; *data_percent*) echo "  340.00 25.00" ;; *lv_size*) echo "  $(cut -d' ' -f2 "$f")" ;; esac ;;
  lvcreate) n=$(echo "$*" | sed 's/.*-n \([^ ]*\).*/\1/'); cp "$(lv "$last")" "$HV/lv/$n" ;;
  lvextend) [ "${HV_FAIL:-}" != lvextend ] || exit 5; size=$(echo "$*" | sed 's/.*-L \([0-9]*\)g.*/\1/'); echo "vms $size.00" >"$(lv "$last")" ;;
  lvremove) rm "$(lv "$last")" ;;
esac
EOF
  printf '#!/usr/bin/env bash\necho "cloud-localds $*" >>"$HV_LOG"; cat "$2" > "$1"; cp "$3" "$HV/meta-data"\n' >"$bin/cloud-localds"
  printf '#!/usr/bin/env bash\necho "sleep $*" >>"$HV_LOG"\n' >"$bin/sleep" # the waits are counted, not sat through
  chmod +x "$bin"/*
  export PATH="$bin:$PATH"
}

# host <op> [args]: the script on stdin and, after it, what node-ctl sends along (HV_INPUT)
host() { { cat "$BATS_TEST_DIRNAME/../scripts/libvirt.sh"; printf '%s' "${HV_INPUT:-}"; } | bash -s -- vg0/vms vg0/noble "$@"; }

@test "create makes the disk a thin snapshot of the base grown to the preset, seeds the cloud-config that followed the script, defines and starts the VM" {
  HV_INPUT=$'#cloud-config\nTS_AUTHKEY=tskey-auth-SECRET\n' run host create web 2 4 40
  [ "$status" -eq 0 ]
  grep -q "sudo lvcreate -q -s -kn -ay -n web vg0/noble" "$HV_LOG"
  grep -q "sudo lvextend -q -L 40g vg0/web" "$HV_LOG"
  [ "$(cat "$NODE_CTL_SEEDS/web.iso")" = $'#cloud-config\nTS_AUTHKEY=tskey-auth-SECRET' ] # all of it, and only it
  ! grep -q SECRET "$HV_LOG" || false # never on a command line
  grep -q "<source dev='/dev/vg0/web'/>" "$HV/web.xml"
  grep -q "<source file='$NODE_CTL_SEEDS/web.iso'/>" "$HV/web.xml"
  grep -q "<memory unit='GiB'>4</memory>" "$HV/web.xml"
  grep -q "<vcpu>2</vcpu>" "$HV/web.xml"
  [ "$(cat "$HV/dom/web")" = running ]
  grep -q "virsh autostart web" "$HV_LOG"
}

@test "create of a VM that exists only makes sure it runs; a disk left by a create cut short is taken as it is" {
  echo "vms 40.00" >"$HV/lv/web"
  HV_INPUT=$'#cloud-config\n' run host create web 2 4 40
  [ "$status" -eq 0 ]
  ! grep -q lvcreate "$HV_LOG" || false
  : >"$HV_LOG"
  run host create web 2 4 40
  [ "$status" -eq 0 ]
  ! grep -q "virsh define" "$HV_LOG" || false
  [ "$(cat "$HV/dom/web")" = running ]
}

@test "a machine named after an LV of the host outside the pool, or after the base, never gets it as a disk nor removes it" {
  HV_INPUT=$'#cloud-config\n' run host create root 2 4 40
  [ "$status" -eq 1 ]
  [[ $output == *"vg0/root exists and is not a machine disk in vg0/vms"* ]] || false
  run host destroy root
  [ "$status" -eq 1 ]
  run host destroy noble
  [ "$status" -eq 1 ]
  ! grep -q lvremove "$HV_LOG" || false
  [ -f "$HV/lv/root" ] && [ -f "$HV/lv/noble" ]
}

@test "destroy removes the domain, its disk and its seed, and finds nothing to do the second time" {
  HV_INPUT=$'#cloud-config\n' host create web 2 4 40
  run host destroy web
  [ "$status" -eq 0 ]
  [ ! -e "$HV/dom/web" ] && [ ! -e "$HV/lv/web" ] && [ ! -e "$NODE_CTL_SEEDS/web.iso" ] || false
  run host destroy web
  [ "$status" -eq 0 ]
}

@test "resize sets vCPUs and memory in the definition and grows the disk, but never shrinks it" {
  HV_INPUT=$'#cloud-config\n' host create web 2 4 40
  run host resize web 4 8 30
  [ "$status" -eq 1 ] # it runs
  host stop web
  run host resize web 4 8 30
  [ "$status" -eq 0 ]
  grep -q "virsh setvcpus web 4 --config$" "$HV_LOG"
  grep -q "virsh setmem web 8388608 --config" "$HV_LOG"
  [ "$(cat "$HV/lv/web")" = "vms 40.00" ]
  run host resize web 4 8 60
  [ "$(cat "$HV/lv/web")" = "vms 60.00" ]
}

@test "stop shuts the VM down and drops its autostart; start brings both back" {
  HV_INPUT=$'#cloud-config\n' host create web 2 4 40
  run host stop web
  [ "$status" -eq 0 ]
  [ "$(cat "$HV/dom/web")" = "shut off" ]
  grep -q "virsh autostart --disable web" "$HV_LOG"
  run host start web
  [ "$(cat "$HV/dom/web")" = running ]
  run host start ghost
  [ "$status" -eq 3 ]
}

@test "info prints the RAM, the pool and a line per domain with its state, memory and NAT address" {
  HV_INPUT=$'#cloud-config\n' host create web 2 4 40
  echo "shut off" >"$HV/dom/old"
  run --separate-stderr host info # a Mac has no /proc/meminfo to read the RAM from
  [ "$status" -eq 0 ]
  [[ ${lines[0]} =~ ^ram_kib\ [0-9]+$ ]] || [ "$(uname)" = Darwin ]
  [ "${lines[1]}" = "pool_gb   340.00 25.00" ]
  [ "${lines[2]}" = "domain old shut_off 4194304 192.168.122.40" ]
  [ "${lines[3]}" = "domain web running 4194304 192.168.122.40" ]
}

@test "eject takes the seed out of the definition and off the disk" {
  HV_INPUT=$'#cloud-config\n' host create web 2 4 40
  run host eject web
  [ "$status" -eq 0 ]
  grep -q "virsh change-media web sda --eject --config" "$HV_LOG"
  [ ! -e "$NODE_CTL_SEEDS/web.iso" ]
}

@test "a machine name that is not one never reaches virsh" {
  run host destroy '-rf'
  [ "$status" -eq 2 ]
  ! grep -q virsh "$HV_LOG" || false
}

@test "a create that fails after the seed leaves no cloud-config behind, and the seed it made says a new instance" {
  export TMPDIR="$BATS_TEST_TMPDIR/tmp"; mkdir -p "$TMPDIR"
  HV_FAIL=define HV_INPUT=$'#cloud-config\nTS_AUTHKEY=tskey-auth-SECRET\n' run host create web 2 4 40
  [ "$status" -ne 0 ]
  [ -z "$(ls -A "$TMPDIR")" ] # user-data held the tailnet key
  [ ! -e "$NODE_CTL_SEEDS/web.iso.tmp" ]
  grep -q "^instance-id: web-[0-9][0-9]*$" "$HV/meta-data" # cloud-init runs the new key even on a disk it already ran on
}

@test "a resize the pool cannot grow leaves the VM's vCPUs and memory as they were" {
  host create web 2 4 40 </dev/null
  host stop web
  : >"$HV_LOG"
  HV_FAIL=lvextend run host resize web 4 8 80
  [ "$status" -ne 0 ]
  ! grep -q "virsh set" "$HV_LOG" || false
}

@test "a host whose libvirt does not answer fails every op, and never takes that for a host without VMs" {
  HV_INPUT=$'#cloud-config\n' host create web 2 4 40
  HV_DOWN=1 run host info
  [ "$status" -eq 1 ]
  [[ $output == *"libvirt does not answer"* ]] || false
  HV_DOWN=1 run host destroy web
  [ "$status" -eq 1 ]
  [ -f "$HV/lv/web" ] # its disk stays: an unanswered virsh is not an absent VM
}

@test "stop powers a guest that ignores the shutdown off after two minutes, and says so" {
  HV_INPUT=$'#cloud-config\n' host create web 2 4 40
  HV_DEAF=1 run host stop web
  [ "$status" -eq 0 ]
  [ "$(cat "$HV/dom/web")" = "shut off" ]
  [[ $output == *"warning: web did not shut down within 2 minutes"* ]] || false
  [ "$(sed -n 's/^sleep //p' "$HV_LOG" | awk '{ s += $1 } END { print s }')" = 120 ]
  : >"$HV_LOG"
  host start web
  run host stop web # one that listens is never cut off
  [ "$status" -eq 0 ]
  ! grep -q "virsh destroy" "$HV_LOG" || false
}

@test "restart asks the guest to reboot and resets only one that did not" {
  HV_INPUT=$'#cloud-config\n' host create web 2 4 40
  run host restart web
  [ "$status" -eq 0 ]
  grep -q "virsh reboot web" "$HV_LOG"
  ! grep -q "virsh reset" "$HV_LOG" || false
  HV_DEAF=1 run host restart web
  [ "$status" -eq 0 ]
  grep -q "virsh reset web" "$HV_LOG"
  [[ $output == *"warning: web did not reboot within 2 minutes; reset it"* ]] || false
  host stop web
  : >"$HV_LOG"
  run host restart web # a VM that is off has nothing to reboot
  [ "$status" -eq 3 ]
  ! grep -q "virsh reboot" "$HV_LOG" || false
}

@test "check names what a host lacks, and answers as info does when it lacks nothing" {
  run --separate-stderr host check
  [ "$status" -eq 0 ]
  [ "${lines[1]}" = "pool_gb   340.00 25.00" ]
  HV_FAIL=net run host check
  [ "$status" -eq 1 ]
  [[ $output == *"no libvirt network default"* ]] || false
  rm "$HV/lv/noble"
  run host check
  [ "$status" -eq 1 ]
  [[ $output == *"no base image vg0/noble"* ]] || false
  rm "$HV/lv/vms"
  run host check
  [ "$status" -eq 1 ]
  [[ $output == *"no thin pool vg0/vms"* ]] || false
  NODE_CTL_SEEDS="$BATS_TEST_TMPDIR/nowhere" run host check
  [ "$status" -eq 1 ]
  [[ $output == *"nowhere is missing or not writable"* ]] || false
}
