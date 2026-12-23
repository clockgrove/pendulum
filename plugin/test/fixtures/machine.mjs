// A machine's load as lib/machine.mjs readPressure reads it, in a directory laid out as Linux's /proc: pressure/cpu,
// pressure/memory, loadavg and meminfo. Tests hand its path to the code under test, so no test reads or holds this
// machine's own slots or load.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const psi = (avg10, avg60) => `some avg10=${avg10.toFixed(2)} avg60=${avg60.toFixed(2)} avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n`;

/**
 * Write (or rewrite) the load in `dir`: `cpu` and `mem` the PSI `some` percents, both its avg10 and its avg60 unless
 * `cpu10` gives CPU's avg10 apart (null: no pressure files, as on a kernel without PSI), `load` the 1-minute load
 * average, `availGb` MemAvailable, `quota` the CPU pressure of a cgroup `capped.service` with a CPU quota,
 * `throttled` the periods that quota has held it back. Returns `dir`.
 */
export function fakeProc(dir, { cpu = 0, cpu10 = cpu, mem = 0, load = 0.5, availGb = 32, quota = null, throttled = 100 } = {}) {
  mkdirSync(join(dir, "pressure"), { recursive: true });
  if (cpu !== null) writeFileSync(join(dir, "pressure", "cpu"), psi(cpu10, cpu));
  if (mem !== null) writeFileSync(join(dir, "pressure", "memory"), psi(mem, mem));
  writeFileSync(join(dir, "loadavg"), `${load.toFixed(2)} 0.00 0.00 1/100 1\n`);
  writeFileSync(join(dir, "meminfo"), `MemTotal:       47185920 kB\nMemFree:         1000000 kB\nMemAvailable:   ${Math.round(availGb * 1024 * 1024)} kB\n`);
  if (quota !== null) {
    const group = join(dir, "cgroup", "user.slice", "capped.service");
    mkdirSync(group, { recursive: true });
    writeFileSync(join(dir, "cgroup", "user.slice", "cpu.stat"), "usage_usec 1\nnr_periods 0\nnr_throttled 0\nthrottled_usec 0\n");
    writeFileSync(join(dir, "cgroup", "user.slice", "cpu.pressure"), psi(quota, quota));
    writeFileSync(join(group, "cpu.stat"), `usage_usec 1\nnr_periods 1000\nnr_throttled ${throttled}\nthrottled_usec 1\n`);
    writeFileSync(join(group, "cpu.pressure"), psi(quota, quota));
  }
  return dir;
}
