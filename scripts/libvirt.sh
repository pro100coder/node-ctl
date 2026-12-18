#!/usr/bin/env bash
# What node-ctl does on a libvirt host (ADR-0026), piped over ssh as
#   bash -s -- <vg>/<thin pool> <vg>/<base image LV> <op> [args]
# and run as the host's node-ctl user: group libvirt, sudo for lvcreate, lvextend, lvremove and lvs only.
# Every op is idempotent: a call cut short is finished by the next one. bash reads a piped script a line at a
# time, so what follows the last line (create's cloud-config, which holds a tailnet key) is the op's stdin and
# never a command line. Runs under the host's bash, and under bash 3.2 in the tests.
set -euo pipefail
export LIBVIRT_DEFAULT_URI=qemu:///system
SEEDS=${NODE_CTL_SEEDS:-/var/lib/node-ctl} # tests: NODE_CTL_SEEDS; node-ctl:libvirt-qemu 750: the seed ISOs, readable by their VM's qemu only

state() { # running, shut_off, paused, ...; absent for no such domain
  local s
  s=$(virsh domstate "$1" 2>/dev/null) || s=absent # no head -1: under pipefail its early exit fails virsh
  s=${s%%$'\n'*}
  echo "${s// /_}"
}

lv_gb() { sudo -n lvs --noheadings --nosuffix --units g -o lv_size "$1" 2>/dev/null | tr -d ' '; }

# A machine's disk is a thin volume of the pool and never the base: a machine named root, swap or after the
# pool must not reach the host's own LVs, and sudo cannot narrow lvremove to the pool.
ours() {
  [ "$vg/$1" != "$base" ] && [ "$(sudo -n lvs --noheadings -o pool_lv "$vg/$1" 2>/dev/null | tr -d ' ')" = "${pool#*/}" ]
}

grow() { # grow <lv> <GB>: lvextend only upward
  if awk -v have="$(lv_gb "$1")" -v want="$2" 'BEGIN { exit !(have < want) }'; then sudo -n lvextend -q -L "${2}g" "$1"; fi
}

op_info() { # what create, start, resize, list, accounts and check read: RAM, pool, every domain
  echo "ram_kib $(awk '/^MemTotal:/ { print $2 }' /proc/meminfo)"
  echo "pool_gb $(sudo -n lvs --noheadings --nosuffix --units g -o lv_size,data_percent "$pool")"
  local d ip domains
  domains=$(virsh list --all --name) # not in the for: a failed virsh there would read as no domains
  for d in $domains; do
    ip=$(virsh domifaddr "$d" 2>/dev/null | awk '$3 == "ipv4" && ip == "" { ip = $4 } END { sub(/\/.*/, "", ip); print ip }') || ip='' # no early exit: under pipefail it fails virsh
    echo "domain $d $(state "$d") $(virsh dominfo "$d" | awk '/^Max memory:/ { print $3 }') ${ip:--}"
  done
}

op_check() { # what a host needs before node-ctl can create a machine there, then op_info
  command -v cloud-localds >/dev/null || { echo "cloud-localds is not installed (apt install cloud-image-utils)" >&2; exit 1; }
  [ -d "$SEEDS" ] && [ -w "$SEEDS" ] || { echo "$SEEDS is missing or not writable by $(id -un)" >&2; exit 1; }
  sudo -n lvs "$pool" >/dev/null || { echo "no thin pool $pool, or no sudo for lvs" >&2; exit 1; }
  sudo -n lvs "$base" >/dev/null || { echo "no base image $base" >&2; exit 1; }
  virsh net-info default >/dev/null || { echo "no libvirt network default" >&2; exit 1; }
  op_info
}

# create <name> <vcpus> <ram GB> <disk GB>, the cloud-config on stdin: a thin snapshot of the base grown to the
# disk (cloud-init's growpart fills it at the first boot), a seed ISO, the domain defined, autostarted, started.
op_create() {
  local name=$1 vcpus=$2 ram=$3 disk=$4 seed=$SEEDS/$1.iso dir
  if [ "$(state "$name")" != absent ]; then op_start "$name"; return; fi
  if sudo -n lvs "$vg/$name" >/dev/null 2>&1; then
    ours "$name" || { echo "$vg/$name exists and is not a machine disk in $pool" >&2; exit 1; }
  else
    sudo -n lvcreate -q -s -kn -ay -n "$name" "$base"
  fi
  grow "$vg/$name" "$disk"
  dir=$(mktemp -d)
  # user-data holds the tailnet key: gone however this ends, and never readable by anyone else meanwhile
  # shellcheck disable=SC2064 # expanded now: the trap fires after this function's locals are gone
  trap "rm -rf '$dir' '$seed.tmp'" EXIT
  umask 077
  cat >"$dir/user-data"
  # a new instance-id per seed: on a disk a cut-short create left, cloud-init would skip the new key otherwise
  printf 'instance-id: %s-%s\nlocal-hostname: %s\n' "$name" "$(date +%s)" "$name" >"$dir/meta-data"
  cloud-localds "$seed.tmp" "$dir/user-data" "$dir/meta-data"
  mv "$seed.tmp" "$seed"
  # q35 with BIOS boot, as the cloud image expects; cache=none and io=native suit a raw block device,
  # discard=unmap hands blocks the guest frees back to the thin pool. libvirt picks the MAC.
  cat >"$dir/domain.xml" <<XML
<domain type='kvm'>
  <name>$name</name>
  <memory unit='GiB'>$ram</memory>
  <vcpu>$vcpus</vcpu>
  <os><type arch='x86_64' machine='q35'>hvm</type><boot dev='hd'/></os>
  <features><acpi/><apic/></features>
  <cpu mode='host-passthrough'/>
  <clock offset='utc'/>
  <devices>
    <disk type='block' device='disk'>
      <driver name='qemu' type='raw' cache='none' io='native' discard='unmap'/>
      <source dev='/dev/$vg/$name'/>
      <target dev='vda' bus='virtio'/>
    </disk>
    <disk type='file' device='cdrom'>
      <driver name='qemu' type='raw'/>
      <source file='$seed'/>
      <target dev='sda' bus='sata'/>
      <readonly/>
    </disk>
    <interface type='network'><source network='default'/><model type='virtio'/></interface>
    <channel type='unix'><target type='virtio' name='org.qemu.guest_agent.0'/></channel>
    <serial type='pty'/>
    <console type='pty'/>
    <rng model='virtio'><backend model='random'>/dev/urandom</backend></rng>
  </devices>
</domain>
XML
  virsh define "$dir/domain.xml" >/dev/null
  op_start "$name"
}

# Autostart follows the inventory's state, so a reboot of the host brings back only the machines that ran.
op_start() {
  [ "$(state "$1")" != absent ] || { echo "no VM $1 on this host" >&2; exit 3; }
  [ "$(state "$1")" = running ] || virsh start "$1" >/dev/null
  virsh autostart "$1" >/dev/null
}

op_stop() { # an ACPI shutdown, two minutes, then the power cord
  [ "$(state "$1")" != absent ] || { echo "no VM $1 on this host" >&2; exit 3; }
  virsh autostart --disable "$1" >/dev/null
  [ "$(state "$1")" != shut_off ] || return 0
  virsh shutdown "$1" >/dev/null
  for _ in $(seq 60); do
    [ "$(state "$1")" != shut_off ] || return 0
    sleep 2
  done
  echo "warning: $1 did not shut down within 2 minutes; powered off hard"
  virsh destroy "$1" >/dev/null
}

op_restart() { # an ACPI reboot; a guest that has not rebooted within 2 minutes is reset
  local log
  [ "$(state "$1")" = running ] || { echo "$1 is not running on this host" >&2; exit 3; }
  log=$(mktemp)
  virsh event "$1" --event reboot --timeout 120 >"$log" 2>&1 & # listening before the reboot is asked for
  sleep 1
  virsh reboot "$1" >/dev/null
  wait $! || true
  if ! grep -q "event 'reboot'" "$log"; then
    echo "warning: $1 did not reboot within 2 minutes; reset it"
    virsh reset "$1" >/dev/null
  fi
  rm -f "$log"
}

# resize <name> <vcpus> <ram GB> <disk GB> on a shut-off domain: the disk first (it only grows, and is what can fail
# for want of room), so a failure leaves the domain's vCPUs and memory those of the preset the inventory goes back
# to; then maximum and current, in the order that works whether they go up or down.
op_resize() {
  local name=$1 vcpus=$2 kib=$(($3 * 1048576)) disk=$4
  [ "$(state "$name")" = shut_off ] || { echo "$name is not shut off" >&2; exit 1; }
  ours "$name" || { echo "$vg/$name is not a machine disk in $pool" >&2; exit 1; }
  grow "$vg/$name" "$disk"
  virsh setvcpus "$name" "$vcpus" --config --maximum >/dev/null 2>&1 || true # up: the maximum first
  virsh setvcpus "$name" "$vcpus" --config >/dev/null
  virsh setvcpus "$name" "$vcpus" --config --maximum >/dev/null # down: the current first
  virsh setmaxmem "$name" "$kib" --config >/dev/null            # lowers the current memory with it
  virsh setmem "$name" "$kib" --config >/dev/null
}

op_destroy() { # the domain, its disk and its seed; what is already gone is skipped
  local name=$1
  if [ "$(state "$name")" != absent ]; then
    [ "$(state "$name")" = shut_off ] || virsh destroy "$name" >/dev/null
    virsh undefine "$name" >/dev/null
  fi
  if sudo -n lvs "$vg/$name" >/dev/null 2>&1; then
    ours "$name" || { echo "$vg/$name is not a machine disk in $pool: left alone" >&2; exit 1; }
    sudo -n lvremove -q -y "$vg/$name"
  fi
  rm -f "$SEEDS/$name.iso"
}

# Once the machine has booted, its cloud-config (with a tailnet key, used by now) leaves the host: the drive
# goes from the definition, the file from the disk. A later boot finds no seed, and cloud-init stays idle.
op_eject() {
  local name=$1
  if virsh domblklist "$name" --inactive 2>/dev/null | grep -F "$SEEDS/$name.iso" >/dev/null; then
    virsh change-media "$name" sda --eject --config >/dev/null
    [ "$(state "$name")" != running ] || virsh change-media "$name" sda --eject --live >/dev/null 2>&1 || true
  fi
  rm -f "$SEEDS/$name.iso"
}

pool=$1 base=$2 op=$3
shift 3
vg=${pool%%/*}
case $op in
  info | check) ;;
  *) [[ ${1:-} =~ ^[a-z0-9][a-z0-9-]*$ ]] || { echo "not a machine name: ${1:-}" >&2; exit 2; } ;;
esac
# state() takes a failed domstate for an absent domain: that holds only while libvirt answers
virsh uri >/dev/null || { echo "libvirt does not answer on this host" >&2; exit 1; }
case $op in
  info) op_info ;;
  check) op_check ;;
  create) op_create "$@" ;;
  start) op_start "$1" ;;
  stop) op_stop "$1" ;;
  restart) op_restart "$1" ;;
  resize) op_resize "$@" ;;
  destroy) op_destroy "$1" ;;
  eject) op_eject "$1" ;;
  *) echo "unknown op: $op" >&2; exit 2 ;;
esac; exit # on the same line: the next one is already the op's stdin
