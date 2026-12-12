import { Buffer } from 'buffer';
import * as hostV8 from 'node:v8';
import { describe, expect, it } from 'vitest';
import { Deserializer, Serializer, deserialize, serialize } from '../../src/v8-serialize';

describe('v8 serialize/deserialize wire fidelity fixes', () => {
  it('preserves host-object backref ordering when hooks write nested values', () => {
    const shared = { hello: 'world' };
    class S extends Serializer {
      override _writeHostObject(_o: object): void {
        this.writeValue(shared);
      }
    }
    class D extends Deserializer {
      override _readHostObject(): unknown {
        return { kind: 'host', inner: this.readValue() };
      }
    }
    const view = new Uint8Array([1]);
    const s = new S();
    s._setTreatArrayBufferViewsAsHostObjects(true);
    s.writeHeader();
    s.writeValue([view, shared, view]);
    const d = new D(s.releaseBuffer());
    d.readHeader();
    const arr = d.readValue() as Array<{ inner?: unknown; hello?: string }>;
    expect(arr[0]).toBe(arr[2]);
    expect(arr[0]!.inner).toBe(arr[1]);
    expect(arr[1]).toEqual({ hello: 'world' });
  });

  it('encodes/decodes RAB tracking and fixed view flags interoperably with node v8', () => {
    const rab = Reflect.construct(ArrayBuffer, [4, { maxByteLength: 16 }]) as ArrayBuffer & {
      resize(n: number): void;
    };
    new Uint8Array(rab).set([1, 2, 3, 4]);
    const payload = { t: new Uint8Array(rab), f: new Uint16Array(rab, 0, 2) };
    const s = new Serializer();
    s.writeHeader();
    s.writeValue(payload);
    const bytes = s.releaseBuffer();
    const hd = new hostV8.Deserializer(bytes);
    hd.readHeader();
    const hv = hd.readValue() as typeof payload;
    (hv.t.buffer as unknown as { resize(n: number): void }).resize(8);
    expect(hv.t.byteLength).toBe(8);
    expect(hv.f.byteLength).toBe(4);

    const hs = new hostV8.Serializer();
    hs.writeHeader();
    hs.writeValue(payload);
    const rd = new Deserializer(hs.releaseBuffer());
    rd.readHeader();
    const rv = rd.readValue() as typeof payload;
    expect(Array.from(rv.t)).toEqual([1, 2, 3, 4]);
    (rv.t.buffer as unknown as { resize(n: number): void }).resize(6);
    expect(rv.t.byteLength).toBe(6);

    // Malformed: byteLen > maxByteLen -> deserialize Error not RangeError.
    expect(() => deserialize(Buffer.from('ff0f7e05020000000000', 'hex'))).toThrow(
      'Unable to deserialize cloned data.',
    );
  });

  it('throws detached clone error through non-constructible _getDataCloneError and supports post-release writes', () => {
    class S extends Serializer {
      override _getDataCloneError(msg?: string): unknown {
        expect(this).toBeInstanceOf(S);
        return Object.assign(new Error(msg), { custom: true });
      }
    }
    const ab = new ArrayBuffer(2);
    structuredClone(ab, { transfer: [ab] });
    const s = new S();
    expect(() => s.writeValue(ab)).toThrowError(
      expect.objectContaining({ message: expect.stringContaining('detached'), custom: true }),
    );
    (s as unknown as { writeUint32(v: unknown): void }).writeUint32('5');
    expect(s.releaseBuffer().toString('hex')).toBe('05');
    s.writeUint32(7);
    expect(s.releaseBuffer().toString('hex')).toBe('07');
  });

  it('uses internal-slot brands, v8 error rules, and rejects WeakRef/FR', () => {
    const spoofed = { [Symbol.toStringTag]: 'Number', x: 1 };
    expect(deserialize(serialize(spoofed))).toEqual({ x: 1 });

    const u = new Uint8Array([9]);
    Object.defineProperty(u, Symbol.toStringTag, { value: 'Int32Array' });
    const bs = new Serializer();
    bs.writeHeader();
    bs.writeValue(u);
    const bd = new Deserializer(bs.releaseBuffer());
    bd.readHeader();
    expect(bd.readValue()).toBeInstanceOf(Uint8Array);

    expect(deserialize(serialize(Object.create(Date.prototype)))).toEqual({});
    const d = new Date(1234);
    Object.defineProperty(d, 'getTime', {
      value: () => {
        throw new Error('shadowed');
      },
    });
    expect((deserialize(serialize(d)) as Date).getTime()).toBe(1234);

    expect(() => serialize(new WeakRef({}))).toThrow(/WeakRef/);
    expect(() => serialize(new FinalizationRegistry(() => {}))).toThrow(/FinalizationRegistry/);

    const te = new Error('msg');
    te.name = 'TypeError';
    expect(deserialize(serialize(te))).toBeInstanceOf(TypeError);

    const plain = Object.assign(Object.create(Error.prototype), { message: 'x' });
    expect(deserialize(serialize(plain))).not.toBeInstanceOf(Error);

    const dom = deserialize(serialize(new DOMException('hello', 'NotFoundError'))) as Error;
    expect(dom).toBeInstanceOf(Error);
    expect(dom.message).toBe('');
  });

  it('handles holey/deleted own properties, rejects bad/dup wire keys, and preserves BOM on SAB input', () => {
    const proto = Object.create(Array.prototype);
    proto[1] = 99;
    const holey: unknown[] = [10, , 20];
    Object.setPrototypeOf(holey, proto);
    const rt = deserialize(serialize(holey)) as unknown[];
    expect(rt[0]).toBe(10);
    expect(Object.hasOwn(rt, 1)).toBe(false);

    const del: Record<string, unknown> = {
      get a() {
        delete del.b;
        return 1;
      },
      b: 2,
    };
    expect(deserialize(serialize(del))).toEqual({ a: 1 });

    // boolean key inside object body is malformed.
    expect(() => deserialize(Buffer.from('ff0f6f54307b01', 'hex'))).toThrow(
      /Unable to deserialize/,
    );
    // extra "length" prop on dense array.
    expect(() => deserialize(Buffer.from('ff0f410022066c656e6774684902240100', 'hex'))).toThrow(
      /Unable to deserialize/,
    );
    // oversized varint for u64.
    const bad64 = new Deserializer(Buffer.alloc(12, 0xff));
    expect(() => bad64.readUint64()).toThrow(/Unable to deserialize/);

    // TAG_UTF8_STRING with leading BOM in a SAB-backed source.
    const wire = Buffer.from([0xff, 0x0f, 0x53, 0x04, 0xef, 0xbb, 0xbf, 0x61]);
    const sabView = new Uint8Array(new SharedArrayBuffer(wire.length));
    sabView.set(wire);
    expect(deserialize(sabView)).toBe('\ufeffa');
  });
});
