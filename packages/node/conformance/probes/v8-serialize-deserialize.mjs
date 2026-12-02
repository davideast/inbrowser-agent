import v8 from 'node:v8';

// 1. v8.serialize / v8.deserialize across rich JS types + circular reference
const circular = { name: 'root' };
circular.self = circular;
const input = {
  undef: undefined,
  nil: null,
  boolT: true,
  boolF: false,
  int: -42,
  float: 3.25,
  negZero: Object.is(-0, -0),
  big: 123456789012345678901234567890n,
  str: 'hello-v8',
  date: new Date('2026-01-02T03:04:05.678Z'),
  re: /node(\d+)/gi,
  map: new Map([
    ['k1', 100],
    ['k2', 200],
  ]),
  set: new Set(['x', 'y']),
  u8: new Uint8Array([10, 20, 30]),
  i32: new Int32Array([-1, 0, 1024]),
  ab: new Uint8Array([7, 8, 9]).buffer,
  err: new TypeError('sample-err'),
  circular,
};

const raw = v8.serialize(input);
const out = v8.deserialize(raw);

// 2. DefaultSerializer / DefaultDeserializer explicit header + primitives
const ds = new v8.DefaultSerializer();
ds.writeHeader();
ds.writeUint32(0x12345678);
ds.writeDouble(6.5);
ds.writeRawBytes(Buffer.from([0xaa, 0xbb, 0xcc]));
ds.writeValue({ tag: 'ok', arr: [1, 2, 3] });
const dsBuf = ds.releaseBuffer();

const dd = new v8.DefaultDeserializer(dsBuf);
const headerOk = dd.readHeader();
const u32 = dd.readUint32();
const dbl = dd.readDouble();
const rawBytesHex = Buffer.from(dd.readRawBytes(3)).toString('hex');
const val = dd.readValue();

// 3. Custom Serializer / Deserializer subclasses
class CustomSerializer extends v8.Serializer {
  writeTagged(code, payload) {
    this.writeUint32(code);
    this.writeValue(payload);
  }
}

class CustomDeserializer extends v8.Deserializer {
  readTagged() {
    const code = this.readUint32();
    const payload = this.readValue();
    return { code, payload };
  }
}

const cs = new CustomSerializer();
cs.writeHeader();
cs.writeTagged(77, { nested: 'custom' });
const cd = new CustomDeserializer(cs.releaseBuffer());
const customHeader = cd.readHeader();
const customObj = cd.readTagged();

// Negative zero check
const negZeroOut = v8.deserialize(v8.serialize(-0));

const catchCode = (fn) => {
  try {
    fn();
    return null;
  } catch (err) {
    return err?.code ?? err?.name ?? String(err);
  }
};
const oneByte = {
  len: v8.isStringOneByteRepresentation.length,
  empty: v8.isStringOneByteRepresentation(''),
  ascii: v8.isStringOneByteRepresentation('hello-v24'),
  latin1: v8.isStringOneByteRepresentation('caf\u00e9\u00ff'),
  twoByte: v8.isStringOneByteRepresentation('hi\u0100'),
  emoji: v8.isStringOneByteRepresentation('\u{1f600}'),
  badNum: catchCode(() => v8.isStringOneByteRepresentation(123)),
  badNull: catchCode(() => v8.isStringOneByteRepresentation(null)),
};

console.log(
  JSON.stringify({
    isBuffer: Buffer.isBuffer(raw),
    undef: out.undef === undefined && 'undef' in out,
    nil: out.nil,
    bools: [out.boolT, out.boolF],
    int: out.int,
    float: out.float,
    isNegZero: Object.is(negZeroOut, -0),
    big: out.big.toString(),
    str: out.str,
    dateIso: out.date instanceof Date ? out.date.toISOString() : null,
    re: out.re instanceof RegExp ? [out.re.source, out.re.flags] : null,
    map: out.map instanceof Map ? [...out.map.entries()] : null,
    set: out.set instanceof Set ? [...out.set.values()] : null,
    u8: out.u8 instanceof Uint8Array ? [...out.u8] : null,
    i32: out.i32 instanceof Int32Array ? [...out.i32] : null,
    ab: out.ab instanceof ArrayBuffer ? [...new Uint8Array(out.ab)] : null,
    err: out.err instanceof TypeError ? [out.err.name, out.err.message] : null,
    circularSelf: out.circular.self === out.circular && out.circular.name === 'root',
    wireFormatVersion: dd.getWireFormatVersion(),
    defaultStream: { headerOk, u32, dbl, rawBytesHex, val },
    customSubclass: { customHeader, customObj },
    oneByte,
  }),
);
