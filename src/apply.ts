// apply: Terraform once per account, in its provider's root and workspace, then what follows from the
// inventory on this computer (~/.ssh/config.d/node-ctl). Used by init and accounts add to register
// the ssh key with a new account, and by every command that edits the inventory; the apply command
// (machine.ts) adds the machine sync.
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { accounts, account, type Config, type Preset } from './config.ts';
import * as contabo from './contabo.ts';
import { UserError } from './errors.ts';
import { editMachine, ensureAccounts, machineNames, readMachine } from './inventory.ts';
import { hostInfo, onHost, presetOf } from './libvirt.ts';
import { ActionFailure, type Progress } from './progress/progress.ts';
import { addr, ensureKey } from './ssh.ts';
import { tfAccount, tfInit } from './terraform.ts';

type Env = Record<string, string | undefined>;
interface Where {
  servers: string;
  home: string;
  sshConfig: string;
}

// A step whose child process failed fails, and so does the step around it, both with the exit status.
async function step(progress: Progress, name: string, key: string, run: () => Promise<{ status: number }>): Promise<void> {
  const ok = await progress.withAction(name, key, async () => {
    const r = await run();
    if (r.status !== 0) throw new ActionFailure('', r.status);
  });
  if (!ok) throw new ActionFailure('', 1);
}

// Contabo refuses a firewall (402) until its instance has finished provisioning, and the provider leaves
// the firewall it created behind, so the next apply fails on the name (409). A machine whose firewall
// Terraform does not hold yet gets its instance on its own first, then its firewall in the full apply
// once Contabo reports the instance up; machines that have one cost nothing extra.
async function contaboInstancesFirst(config: Config, at: Where, progress: Progress, env: Env, tag: string): Promise<void> {
  const tf = { config, home: at.home, servers: at.servers, progress, env };
  const state = await tfAccount({ ...tf, capture: true }, tag, ['state', 'list']);
  const have = new Set(state.status === 0 ? state.stdout.split('\n') : []);
  const waits = machineNames(at.servers).filter((name) => {
    const m = readMachine(at.servers, name);
    return m.account === tag && m.state !== 'archived' && !have.has(`contabo_firewall.dev["${name}"]`);
  });
  if (!waits.length) return;
  const targets = waits.map((name) => `-target=contabo_instance.dev["${name}"]`);
  await step(progress, `terraform apply (${tag}, instances)`, 'apply', () =>
    tfAccount(tf, tag, ['apply', '-input=false', '-no-color', '-auto-approve', ...targets]),
  );
  for (const name of waits) {
    await step(progress, `Wait for the ${name} instance`, 'wait', () =>
      contabo.waitInstance(env, config.contabo[tag]!, name).then(
        () => ({ status: 0 }),
        (e: unknown) => {
          progress.log(e instanceof Error ? e.message : String(e), 'stderr');
          return { status: 1 };
        },
      ),
    );
  }
}

const runningOn = (config: Config, servers: string, tags = Object.keys(config.libvirt)) =>
  machineNames(servers).filter((name) => {
    const m = readMachine(servers, name);
    return m.state === 'running' && tags.includes(m.account ?? '');
  });

// An apply goes over ssh to every libvirt host with a running machine, whichever command runs it: the key is in
// the agent before the first step, while ssh-add can still ask for its passphrase. False when it did not load.
export async function hostKey(config: Config, servers: string, progress: Progress, env: Env): Promise<boolean> {
  if (!runningOn(config, servers).length) return true;
  return ensureKey(progress, config.sshPublicKeyFile, env);
}

interface Vms {
  missing: Map<string, Preset>;
  off: string[];
}

// What the host lacks of its running machines: a VM (a create, a restore, one lost by hand), or only its power
// (its guest shut itself down, a start cut short). Read before that host's Terraform, so a missing VM whose preset
// is gone from the config mints no key. undefined when the host could not be read.
async function readVms(config: Config, at: Where, progress: Progress, env: Env, tag: string): Promise<Vms | undefined> {
  const vms: Vms = { missing: new Map(), off: [] };
  const wanted = runningOn(config, at.servers, [tag]);
  if (!wanted.length) return vms;
  const read = await progress.withAction(`Read ${tag}`, 'host', async () => {
    try {
      const { domains } = await hostInfo({ config, env }, tag);
      for (const name of wanted) {
        if (!domains[name]) vms.missing.set(name, presetOf(config, tag, readMachine(at.servers, name).type));
        else if (domains[name].state === 'shut_off') vms.off.push(name);
      }
    } catch (e) {
      throw new ActionFailure(e instanceof Error ? e.message : String(e));
    }
  });
  return read ? vms : undefined;
}

// Terraform has minted the keys and rendered the cloud-configs; a missing VM is made from them, one that is off
// is started. A key is single-use, so a VM made again gets its key replaced first. Nothing is ever deleted here:
// destroy, archive and restore do that, and a VM the inventory does not name stays the host's own (ADR-0026).
async function libvirtMachines(config: Config, at: Where, progress: Progress, env: Env, tag: string, { missing, off }: Vms): Promise<void> {
  for (const name of off) await step(progress, `Start the ${name} VM`, 'vm', () => onHost({ config, env, progress }, tag, 'start', [name]));
  if (!missing.size) return;
  const tf = { config, home: at.home, servers: at.servers, progress, env };
  // the cloud-config holds a tailnet key: captured, never a log line
  const outputs = async () => {
    const out = await tfAccount({ ...tf, capture: true }, tag, ['output', '-json']);
    if (out.status !== 0) throw new ActionFailure(`terraform output failed for ${tag}`, out.status);
    const o = JSON.parse(out.stdout) as { user_data: { value: Record<string, string> }; spent_keys: { value: string[] } };
    return { data: o.user_data.value, spent: o.spent_keys.value };
  };
  const first = await outputs();
  let data = first.data;
  const again = [...missing.keys()].filter((name) => first.spent.includes(name));
  if (again.length) {
    const replace = again.map((name) => `-replace=tailscale_tailnet_key.dev["${name}"]`);
    await step(progress, `terraform apply (${tag}, new keys)`, 'apply', () =>
      tfAccount(tf, tag, ['apply', '-input=false', '-no-color', '-auto-approve', ...replace]),
    );
    ({ data } = await outputs());
  }
  for (const [name, p] of missing) {
    await step(progress, `Create the ${name} VM`, 'vm', async () => {
      if (!data[name]) {
        progress.log(`terraform output has no cloud-config for ${name}`, 'stderr');
        return { status: 1 };
      }
      return onHost({ config, env, progress }, tag, 'create', [name, p.vcpus, p.ram_gb, p.disk_gb], `${data[name]}\n`);
    });
  }
}

// do_apply: what the Apply Terraform step runs; resize runs it alone, to undo its edit when it fails. tags: the
// accounts of the machines the command is about. A libvirt host that does not answer fails the apply when it is
// one of them, or when there are none (the whole inventory); otherwise it is left as it is, with a warning.
export async function doApply(config: Config, at: Where, progress: Progress, env: Env, tags?: string[]): Promise<void> {
  const tf = { config, home: at.home, servers: at.servers, progress, env };
  await step(progress, 'terraform init', 'init', () => tfInit(tf, 'hetzner'));
  if (Object.keys(config.contabo).length) await step(progress, 'terraform init (contabo)', 'init', () => tfInit(tf, 'contabo'));
  if (Object.keys(config.libvirt).length) await step(progress, 'terraform init (libvirt)', 'init', () => tfInit(tf, 'libvirt'));
  for (const tag of accounts(config)) {
    const provider = account(config, tag)?.provider;
    if (provider === 'contabo') await contaboInstancesFirst(config, at, progress, env, tag);
    const vms = provider === 'libvirt' ? await readVms(config, at, progress, env, tag) : undefined;
    if (provider === 'libvirt' && !vms) {
      if (!tags || tags.includes(tag)) throw new ActionFailure(`could not read ${tag}`);
      progress.warn(`${tag} was skipped: its machines are as they were; once it answers: node-ctl apply`);
      continue;
    }
    await step(progress, `terraform apply (${tag})`, 'apply', () => tfAccount(tf, tag, ['apply', '-input=false', '-no-color', '-auto-approve']));
    if (vms) await libvirtMachines(config, at, progress, env, tag, vms);
  }
}

// Generated, never merged: plain ssh node-ctl-<name> for every running machine, with the resolved
// tailnet address (MagicDNS may answer nothing on the host) and tssh's host-key stance. The node-ctl-
// prefix keeps the entries from shadowing the user's own.
async function writeSshConfig(servers: string, file: string, env: Env): Promise<void> {
  let text = '# Generated by node-ctl — edits are overwritten. Machines: node-ctl list\n';
  for (const name of machineNames(servers)) {
    if (readMachine(servers, name).state !== 'running') continue;
    text += `\nHost node-ctl-${name}\n  HostName ${await addr(name, env)}\n  User node-ctl-user\n  StrictHostKeyChecking no\n  UserKnownHostsFile /dev/null\n`;
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
}

export async function updateSshConfig(servers: string, file: string, progress: Progress, env: Env): Promise<void> {
  try {
    await writeSshConfig(servers, file, env);
  } catch {
    progress.warn(`could not write ${file}; node-ctl ssh still works`);
  }
}

export async function apply(config: Config, at: Where, progress: Progress, env: Env, tags?: string[], retry = 'node-ctl apply'): Promise<void> {
  ensureAccounts(config, at.servers); // a machine of an unknown account is in no workspace, and no apply would ever see it
  await hostKey(config, at.servers, progress, env); // not loaded: the host's own step fails and says so
  if (!(await progress.withAction('Apply Terraform', 'apply', () => doApply(config, at, progress, env, tags)))) {
    throw new UserError(`terraform apply failed: the inventory is updated, the infrastructure is not; fix the cause, then: ${retry}`);
  }
  for (const name of machineNames(at.servers)) {
    const m = readMachine(at.servers, name);
    // a stopped machine's VPS is gone now: its stop is over
    if (m.state !== 'running' && m.stopping != null) editMachine(at.servers, name, (e) => delete e.stopping);
  }
  await updateSshConfig(at.servers, at.sshConfig, progress, env);
}
