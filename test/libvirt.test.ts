// What node-ctl reads from a libvirt host, and the capacity rule create, start and resize refuse by.
import { expect, test } from 'bun:test';
import { loadConfig } from '../src/config.ts';
import { capacity, onHost, parseInfo } from '../src/libvirt.ts';
import { Progress } from '../src/progress/progress.ts';
import { JsonRenderer } from '../src/progress/render/json.ts';
import { fakeBins, Sink } from './helpers.ts';

const GiB = 1048576; // KiB

// As scripts/libvirt.sh prints it: MemTotal, the thin pool's size and data%, then a line per domain.
const INFO = `ram_kib ${64 * GiB}
pool_gb   340.00 25.00
domain vm1 running ${8 * GiB} 192.168.122.12
domain smoke shut_off ${2 * GiB} -
domain web paused ${4 * GiB} -
`;

const host = { host: 'kvm1', user: 'node-ctl', pool: 'vg0/vms', base: 'vg0/noble', reserve_ram_gb: 4, types: {} };

test("the host's answer reads as its RAM, the pool's free space and each domain's state, memory and NAT address", () => {
  expect(parseInfo(INFO)).toEqual({
    ramGb: 64,
    poolGb: 340,
    freeGb: 255,
    domains: {
      vm1: { state: 'running', ramGb: 8, ipv4: '192.168.122.12' },
      smoke: { state: 'shut_off', ramGb: 2 },
      web: { state: 'paused', ramGb: 4 },
    },
  });
});

test('a machine fits while the RAM of the VMs that hold memory plus its own stays within the host minus the reserve', () => {
  const info = parseInfo(INFO); // 64 - 4 reserved = 60; vm1 8 and the paused web 4 hold 12, smoke is off
  expect(capacity(info, 'kvm1', host, 'new', { vcpus: 2, ram_gb: 48, disk_gb: 10 }, 10)).toBeUndefined();
  expect(capacity(info, 'kvm1', host, 'new', { vcpus: 2, ram_gb: 49, disk_gb: 10 }, 10)).toBe(
    'kvm1 has 60 GB of RAM for machines (64 minus reserve_ram_gb 4) and its running VMs hold 12: new needs 49',
  );
});

test("a resize does not count the machine's own running memory against it", () => {
  expect(capacity(parseInfo(INFO), 'kvm1', host, 'vm1', { vcpus: 4, ram_gb: 56, disk_gb: 10 }, 0)).toBeUndefined();
});

test('a disk that would need more than the thin pool has free is refused; exactly what is free fits', () => {
  const info = parseInfo(INFO);
  expect(capacity(info, 'kvm1', host, 'new', { vcpus: 1, ram_gb: 1, disk_gb: 255 }, 255)).toBeUndefined();
  expect(capacity(info, 'kvm1', host, 'new', { vcpus: 1, ram_gb: 1, disk_gb: 256 }, 256)).toBe('the thin pool vg0/vms of kvm1 has 255 GB free: new needs 256');
});

test('an answer without the RAM or pool lines is no answer, not a host with nothing free', () => {
  expect(() => parseInfo('domain a running 1 -\n')).toThrow('the host answered no RAM and thin pool figures');
});

test("a host's output reaches the log without carriage returns and escape codes, as every other child's does", async () => {
  const { PATH } = fakeBins({ ssh: "cat >/dev/null; printf '\\033[1mdone\\r\\n'" });
  const out = new Sink();
  const progress = new Progress(() => [new JsonRenderer(out)], new Sink());
  const config = { ...loadConfig('/nonexistent/node-ctl.yaml', {}), libvirt: { kvm1: host } };
  await progress.withAction('Stop', 'power', () => onHost({ config, env: { PATH }, progress }, 'kvm1', 'stop', ['vm1']));
  const messages = out.lines().map((l) => JSON.parse(l) as { event_type: string; message?: string });
  expect(messages.filter((e) => e.message?.includes('done')).map((e) => e.message)).toEqual(['[1mdone']);
});
