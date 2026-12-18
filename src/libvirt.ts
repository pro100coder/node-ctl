// A libvirt host (ADR-0026): KVM machines on a server of one's own. Terraform only mints their tailnet keys and
// renders their cloud-config; everything else is scripts/libvirt.sh, piped over ssh to the host's own node-ctl
// user (libvirt group, sudo for lvcreate, lvextend, lvremove and lvs only), one operation per call.
import type { Config, LibvirtHost, Preset } from './config.ts';
import { UserError } from './errors.ts';
import type { Progress } from './progress/progress.ts';
import { clean, spawn } from './proc.ts';
import script from '../scripts/libvirt.sh' with { type: 'text' };

type Env = Record<string, string | undefined>;
interface Host {
  config: Config;
  env: Env;
  progress?: Progress;
}

interface Domain {
  state: string; // virsh domstate with _ for spaces: running, shut_off, paused, ...
  ramGb: number;
  ipv4?: string; // its address in the NAT, while libvirt's DHCP has a lease for it
}

export interface HostInfo {
  ramGb: number;
  poolGb: number;
  freeGb: number;
  domains: Record<string, Domain>;
}

const GB = (kib: number) => kib / 1048576;
export const round = (gb: number) => Math.floor(gb * 10) / 10; // a tenth of a GB, never more than there is

// The answer of the info operation: MemTotal, the pool's size and data%, then a line per domain.
export function parseInfo(text: string): HostInfo {
  let ram: number | undefined;
  let pool: [number, number] | undefined;
  const domains: Record<string, Domain> = {};
  for (const line of text.split('\n')) {
    const [kind, ...w] = line.trim().split(/\s+/);
    if (kind === 'ram_kib') ram = GB(Number(w[0]));
    else if (kind === 'pool_gb') pool = [Number(w[0]), Number(w[1])];
    else if (kind === 'domain' && w.length === 4) {
      domains[w[0]!] = { state: w[1]!, ramGb: GB(Number(w[2])), ...(w[3] !== '-' ? { ipv4: w[3] } : {}) };
    }
  }
  if (ram === undefined || !pool || [ram, ...pool].some(Number.isNaN)) throw new Error('the host answered no RAM and thin pool figures');
  return { ramGb: ram, poolGb: pool[0], freeGb: Math.round((pool[0] - (pool[0] * pool[1]) / 100) * 10) / 10, domains };
}

// Why name cannot have that preset now, undefined when it can: the memory every VM holding some takes (the
// machine's own excepted, it is being replaced) plus its own must stay within the host's RAM minus the reserve,
// and the disk it grows by must be free in the thin pool. vCPUs are shared, so they are not counted.
// shortcut: the pool is thin, so free space now is no promise for later; dmeventd grows it into the VG.
export function capacity(info: HostInfo, tag: string, host: LibvirtHost, name: string, preset: Preset, growGb: number): string | undefined {
  const { room, held } = ram(info, host, name);
  if (held + preset.ram_gb > room) {
    return `${tag} has ${room} GB of RAM for machines (${Math.floor(info.ramGb)} minus reserve_ram_gb ${host.reserve_ram_gb}) and its running VMs hold ${round(held)}: ${name} needs ${preset.ram_gb}`;
  }
  if (growGb > info.freeGb) return `the thin pool ${host.pool} of ${tag} has ${info.freeGb} GB free: ${name} needs ${growGb}`;
  return undefined;
}

// The RAM a host has for machines, and what the VMs holding memory take of it (but name's own).
export function ram(info: HostInfo, host: LibvirtHost, name = ''): { room: number; held: number } {
  const held = Object.entries(info.domains)
    .filter(([n, d]) => n !== name && d.state !== 'shut_off')
    .reduce((sum, [, d]) => sum + d.ramGb, 0);
  return { room: Math.floor(info.ramGb) - host.reserve_ram_gb, held };
}

// BatchMode: nobody to ask. accept-new: the first call records the host's key, a changed one is refused.
// The pool and the base go first, as words: loadConfig let only plain values through.
function argv(h: LibvirtHost, op: string, args: (string | number)[]): string[] {
  return ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=accept-new', `${h.user}@${h.host}`, 'bash', '-s', '--', h.pool, h.base, op, ...args.map(String)];
}

// One operation of scripts/libvirt.sh on that host. input follows the script on stdin (create's cloud-config,
// which holds a tailnet key: never argv). With a progress its lines are log events of the open action, and a
// line the script starts with "warning: " is a warning.
export function onHost(h: Host, tag: string, op: string, args: (string | number)[] = [], input = '') {
  const host = h.config.libvirt[tag];
  if (!host) throw new UserError(`no libvirt host ${tag} in ${h.config.file}`);
  const { progress } = h;
  const onLine = progress
    ? (line: string, stream: 'stdout' | 'stderr') => (line.startsWith('warning: ') ? progress.warn(line.slice('warning: '.length)) : progress.log(clean(line), stream))
    : undefined;
  return spawn(argv(host, op, args), { stdin: script + input, env: h.env, onLine });
}

export async function hostInfo(h: Host, tag: string, op: 'info' | 'check' = 'info'): Promise<HostInfo> {
  const r = await onHost({ ...h, progress: undefined }, tag, op);
  if (r.status !== 0) throw new Error(r.stderr.replace(/\n+$/, '') || `ssh to ${tag} failed with ${r.status}`);
  return parseInfo(r.stdout);
}

// What a command that is about to act on a host must read first: a host that does not answer is the user's to fix.
export async function readHost(h: Host, tag: string): Promise<HostInfo> {
  try {
    return await hostInfo(h, tag);
  } catch (e) {
    throw new UserError(`could not read ${tag}: ${e instanceof Error ? e.message : String(e)}; node-ctl check`);
  }
}

// The ssh destination of a host, for a command the user runs there by hand.
export const sshTo = (config: Config, tag: string) => `${config.libvirt[tag]!.user}@${config.libvirt[tag]!.host}`;

// What a libvirt machine cannot have, refused with the way it does get it.
export const NO_VOLUME = 'no volumes on a libvirt host: a bigger disk is a bigger preset (node-ctl resize)';
export const noPorts = (name: string) => `a libvirt machine has no public address: publish a port with node-ctl expose ${name} <port> (Tailscale Funnel)`;

// The preset a machine's type names on its host; refused with the list of those there are.
export function presetOf(config: Config, tag: string, type: string | undefined): Preset {
  const types = config.libvirt[tag]?.types ?? {};
  const p = types[type ?? ''];
  if (!p) throw new UserError(`no preset '${type ?? ''}' in libvirt.${tag}.types of ${config.file} (presets: ${Object.keys(types).join(' ') || 'none'})`);
  return p;
}

// "<name> 2 vCPU, 4G RAM, 40G disk" per preset, the menu create and resize show.
export const presetRows = (types: Record<string, Preset>) => Object.entries(types).map(([n, p]) => `${n} ${p.vcpus} vCPU, ${p.ram_gb}G RAM, ${p.disk_gb}G disk`);

// What a machine's disk would grow by to reach that preset: a disk never shrinks.
export const growth = (preset: Preset, current?: Preset) => Math.max(0, preset.disk_gb - (current?.disk_gb ?? 0));
