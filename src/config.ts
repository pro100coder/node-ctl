// node-ctl.yaml (ADR-0017): read once, narrowed here into a typed shape. Unlike the bash load_config,
// nothing lands in process.env: every credential is handed to the one call that needs it, as the
// environment of that child process (hc, cb, tf_account did the same per account).
import { existsSync, readFileSync } from 'node:fs';
import { UserError } from './errors.ts';

export type Provider = 'hetzner' | 'contabo' | 'libvirt';

interface ContaboAccount {
  client_id: string;
  client_secret: string;
  user: string;
  password: string;
}

// A size preset of a libvirt host: what `type` names in the inventory of a machine there.
export interface Preset {
  vcpus: number;
  ram_gb: number;
  disk_gb: number;
}

// A KVM host reached over ssh as a user of its own (ADR-0026); nothing secret, ssh's own keys get in.
export interface LibvirtHost {
  host: string; // the ssh destination; ~/.ssh/config may resolve it
  user: string;
  pool: string; // <vg>/<thin pool>: every machine's disk is a thin LV <vg>/<name> in it
  base: string; // <vg>/<lv>: the base image every new disk is a thin snapshot of
  reserve_ram_gb: number;
  types: Record<string, Preset>;
}

export interface Config {
  file: string; // as the messages name it
  hetzner: Record<string, string>; // tag → API token
  contabo: Record<string, ContaboAccount>;
  libvirt: Record<string, LibvirtHost>;
  tailscale: { client_id: string; client_secret: string };
  restic: { repository: string; password: string; access_key_id: string; secret_access_key: string };
  sshPublicKeyFile: string;
  defaults: { type: string; location: string; contaboType: string; contaboLocation: string };
}

type Raw = Record<string, unknown>;

function mapping(v: unknown, file: string, key: string): Raw {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new UserError(`${file}: ${key} must be a mapping`);
  return v as Raw;
}

// jq -r printed any scalar as text, so a token YAML reads as a number stays the text of the file.
function str(v: unknown, file: string, key: string, fallback = ''): string {
  if (v === undefined || v === null) return fallback;
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  throw new UserError(`${file}: ${key} must be a string`);
}

// These reach a shell on the host as words of a command: plain values only, checked here once.
const LV = /^[A-Za-z0-9+_.][A-Za-z0-9+_.-]*\/[A-Za-z0-9+_.][A-Za-z0-9+_.-]*$/;
const WORD = /^[A-Za-z0-9_.][A-Za-z0-9_.@:-]*$/;

function libvirtHost(tag: string, raw: Raw, file: string): LibvirtHost {
  const at = `libvirt.${tag}`;
  const text = (key: string, fallback: string, re: RegExp, what: string) => {
    const v = str(raw[key], file, `${at}.${key}`, fallback);
    if (!re.test(v)) throw new UserError(`${file}: ${at}.${key} must be ${what}`);
    return v;
  };
  const whole = (v: unknown, key: string, fallback?: number) => {
    if ((v === undefined || v === null) && fallback !== undefined) return fallback;
    if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) throw new UserError(`${file}: ${key} must be a whole number above 0`);
    return v;
  };
  const types: Record<string, Preset> = {};
  for (const [name, value] of Object.entries(mapping(raw.types, file, `${at}.types`))) {
    const p = mapping(value, file, `${at}.types.${name}`);
    const key = (k: string) => `${at}.types.${name}.${k}`;
    types[name] = { vcpus: whole(p.vcpus, key('vcpus')), ram_gb: whole(p.ram_gb, key('ram_gb')), disk_gb: whole(p.disk_gb, key('disk_gb')) };
  }
  const pool = text('pool', 'vg0/vms', LV, '<vg>/<lv>');
  return {
    host: text('host', tag, WORD, 'a host name or address'),
    user: text('user', 'node-ctl', WORD, 'a user name'),
    pool,
    base: text('base', `${pool.split('/')[0]}/noble`, LV, '<vg>/<lv>'),
    reserve_ram_gb: raw.reserve_ram_gb === 0 ? 0 : whole(raw.reserve_ram_gb, `${at}.reserve_ram_gb`, 4),
    types,
  };
}

export function loadConfig(file: string, env: Record<string, string | undefined>): Config {
  let doc: unknown = null;
  if (existsSync(file)) {
    try {
      doc = Bun.YAML.parse(readFileSync(file, 'utf8'));
    } catch {
      throw new UserError(`${file} is not valid YAML`);
    }
  }
  const root = mapping(doc, file, 'the document');
  const section = (key: string) => mapping(root[key], file, key);
  const field = (raw: Raw, key: string, at: string, fallback = '') => str(raw[key], file, `${at}.${key}`, fallback);

  const hetzner: Record<string, string> = {};
  for (const [tag, token] of Object.entries(section('hetzner'))) hetzner[tag] = str(token, file, `hetzner.${tag}`);
  const contabo: Record<string, ContaboAccount> = {};
  for (const [tag, value] of Object.entries(section('contabo'))) {
    const a = mapping(value, file, `contabo.${tag}`);
    const at = `contabo.${tag}`;
    contabo[tag] = {
      client_id: field(a, 'client_id', at),
      client_secret: field(a, 'client_secret', at),
      user: field(a, 'user', at),
      password: field(a, 'password', at),
    };
  }
  const libvirt: Record<string, LibvirtHost> = {};
  for (const [tag, value] of Object.entries(section('libvirt'))) libvirt[tag] = libvirtHost(tag, mapping(value, file, `libvirt.${tag}`), file);
  const ts = section('tailscale');
  const restic = section('restic');
  const defaults = section('defaults');
  const contaboDefaults = mapping(defaults.contabo, file, 'defaults.contabo');
  const key = str(root.ssh_public_key_file, file, 'ssh_public_key_file', '~/.ssh/id_ed25519.pub');
  return {
    file,
    hetzner,
    contabo,
    libvirt,
    tailscale: { client_id: field(ts, 'client_id', 'tailscale'), client_secret: field(ts, 'client_secret', 'tailscale') },
    restic: {
      repository: field(restic, 'repository', 'restic'),
      password: field(restic, 'password', 'restic'),
      access_key_id: field(restic, 'access_key_id', 'restic'),
      secret_access_key: field(restic, 'secret_access_key', 'restic'),
    },
    // only a leading ~, as ${SSH_PUBLIC_KEY_FILE/#\~/$HOME}
    sshPublicKeyFile: key.startsWith('~') ? `${env.HOME ?? ''}${key.slice(1)}` : key,
    defaults: {
      type: field(defaults, 'type', 'defaults', 'cx23'),
      location: field(defaults, 'location', 'defaults', 'nbg1'),
      contaboType: field(contaboDefaults, 'type', 'defaults.contabo', 'V45'),
      contaboLocation: field(contaboDefaults, 'location', 'defaults.contabo', 'EU'),
    },
  };
}

// Every tag, Hetzner first, then Contabo, then the libvirt hosts, each provider's sorted (jq keys):
// apply, check and the messages list them so.
export function accounts(c: Config): string[] {
  return [...Object.keys(c.hetzner).sort(), ...Object.keys(c.contabo).sort(), ...Object.keys(c.libvirt).sort()];
}

const NAMES = { hetzner: 'a Hetzner', contabo: 'a Contabo', libvirt: 'a libvirt' };

// The account a tag names, undefined for an unknown tag. A tag under both providers cannot say where a
// machine lives, so it is refused at the lookup (as ensure_account did), not at load: init must still
// be able to read the file to fix it.
export function account(c: Config, tag: string): { tag: string; provider: Provider } | undefined {
  const found = (['hetzner', 'contabo', 'libvirt'] as const).filter((p) => Object.hasOwn(c[p], tag));
  if (found.length > 1) throw new UserError(`the tag ${tag} names ${found.map((p) => NAMES[p]).join(' and ')} account in ${c.file}; a tag must name one`);
  return found[0] ? { tag, provider: found[0] } : undefined;
}

// The environment one call runs with for that account, under the names the Terraform providers and the
// APIs' clients read. Empty for an unknown tag (hc_tag ran with an empty token).
export function credentials(c: Config, tag: string): Record<string, string> {
  const a = account(c, tag);
  if (a?.provider === 'contabo') {
    const k = c.contabo[tag]!;
    return {
      CNTB_OAUTH2_CLIENT_ID: k.client_id,
      CNTB_OAUTH2_CLIENT_SECRET: k.client_secret,
      CNTB_OAUTH2_USER: k.user,
      CNTB_OAUTH2_PASS: k.password,
    };
  }
  if (a?.provider === 'libvirt') return {}; // the Terraform root of a host only mints tailnet keys
  return { HCLOUD_TOKEN: a ? c.hetzner[tag]! : '' };
}

export function tailscaleEnv(c: Config): Record<string, string> {
  return { TAILSCALE_OAUTH_CLIENT_ID: c.tailscale.client_id, TAILSCALE_OAUTH_CLIENT_SECRET: c.tailscale.client_secret };
}

// restic reads these names, on this computer and in the script piped to a machine.
export function resticEnv(c: Config): Record<string, string> {
  return {
    RESTIC_REPOSITORY: c.restic.repository,
    RESTIC_PASSWORD: c.restic.password,
    AWS_ACCESS_KEY_ID: c.restic.access_key_id,
    AWS_SECRET_ACCESS_KEY: c.restic.secret_access_key,
  };
}
