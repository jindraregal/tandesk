// Minimal ustar writer: enough to hand Docker a build context or a single file
// for putArchive, without a dependency.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export type TarEntry = { name: string; data: Buffer; mode?: number; uid?: number; gid?: number };

function header(entry: TarEntry): Buffer {
  const h = Buffer.alloc(512);
  let name = entry.name;
  let prefix = "";
  if (Buffer.byteLength(name) > 100) {
    const cut = name.lastIndexOf("/", 154);
    prefix = name.slice(0, cut);
    name = name.slice(cut + 1);
    if (Buffer.byteLength(name) > 100 || Buffer.byteLength(prefix) > 155) throw new Error(`path too long for tar: ${entry.name}`);
  }
  const octal = (n: number, len: number) => n.toString(8).padStart(len - 1, "0") + "\0";
  h.write(name, 0);
  h.write(octal(entry.mode ?? 0o644, 8), 100);
  h.write(octal(entry.uid ?? 0, 8), 108);
  h.write(octal(entry.gid ?? 0, 8), 116);
  h.write(octal(entry.data.length, 12), 124);
  h.write(octal(Math.floor(Date.now() / 1000), 12), 136);
  h.write("        ", 148); // checksum placeholder
  h.write("0", 156); // regular file
  h.write("ustar\u000000", 257);
  h.write(prefix, 345);
  let sum = 0;
  for (const byte of h) sum += byte;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return h;
}

export function tar(entries: TarEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    parts.push(header(e), e.data);
    const pad = (512 - (e.data.length % 512)) % 512;
    if (pad) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

/** Every file under `dir`, sorted, as tar entries with their mode preserved. */
export function dirEntries(dir: string): TarEntry[] {
  const out: TarEntry[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) out.push({ name: relative(dir, p), data: readFileSync(p), mode: st.mode & 0o777 });
    }
  };
  walk(dir);
  return out;
}
