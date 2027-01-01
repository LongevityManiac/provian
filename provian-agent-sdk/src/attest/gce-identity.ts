/**
 * The machine Google names inside the certificate of a Compute Engine vTPM's attestation key: the
 * X.509 extension 1.3.6.1.4.1.11129.2.1.21, as google/go-tpm-tools reads it (`server/verify.go`):
 *
 *   SEQUENCE { zone UTF8String, project_number INTEGER, project_id UTF8String, instance_id INTEGER,
 *              instance_name UTF8String, [0] EXPLICIT SEQUENCE { [0] security_version INTEGER,
 *              [1] is_production BOOLEAN, … } OPTIONAL }
 */
import type { HardwareMachine } from './evidence';
import { findExtensionValue, readTlv } from './x509';

const OID = '1.3.6.1.4.1.11129.2.1.21';
type Item = { readonly tag: number; readonly value: Buffer };

/** The items of a constructed value, or null when they do not fill it exactly. */
function items(buf: Buffer): Item[] | null {
  const out: Item[] = [];
  for (let at = 0; at < buf.length;) {
    const t = readTlv(buf, at);
    if (!t) return null;
    out.push({ tag: t.tag, value: buf.subarray(t.start, t.end) });
    at = t.end;
  }
  return out;
}

const text = (i: Item | undefined): string | null => (i?.tag === 0x0c && i.value.length > 0 ? i.value.toString('utf8') : null);
/** A non-negative INTEGER of at most 64 bits as decimal: an instance id does not fit a JavaScript number. */
const decimal = (i: Item | undefined): string | null => (i?.tag === 0x02 && i.value.length > 0 && i.value.length <= 9 && !(i.value[0] & 0x80) ? BigInt(`0x${i.value.toString('hex')}`).toString() : null);

/** The machine, null when the certificate names none, or `malformed`. */
export function gceIdentityOf(certificate: Buffer): HardwareMachine | null | 'malformed' {
  const ext = findExtensionValue(certificate, OID);
  if (!ext) return null;
  const outer = readTlv(ext, 0);
  const fields = outer && outer.tag === 0x30 && outer.end === ext.length ? items(ext.subarray(outer.start, outer.end)) : null;
  if (!fields) return 'malformed';
  const zone = text(fields[0]), number = decimal(fields[1]), project = text(fields[2]), id = decimal(fields[3]), name = text(fields[4]);
  if (!zone || !number || !project || !id || !name) return 'malformed';
  const machine: HardwareMachine = { project_id: project, project_number: number, zone, instance_id: id, instance_name: name };
  const wrapper = fields.find((f) => f.tag === 0xa0);
  if (!wrapper) return machine;
  const inner = readTlv(wrapper.value, 0);
  const security = inner && inner.tag === 0x30 ? items(wrapper.value.subarray(inner.start, inner.end)) : null;
  const flag = security?.find((f) => f.tag === 0xa1);
  const bool = flag && readTlv(flag.value, 0);
  if (!security || (flag && (!bool || bool.tag !== 0x01 || bool.length !== 1))) return 'malformed';
  return { ...machine, ...(flag && bool ? { production: flag.value[bool.start] !== 0 } : {}) };
}
