import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { submitPdf } from '../connector/sumatra-helper.js';
import { localPrinterSubnets, discoverNetworkPrinters, parseIppModel, askIppModel } from '../connector/network-printer.js';
import { classifyConnection } from '../server/printer-capabilities.js';

const quiet = t => { t.mock.method(console, 'warn', () => {}); t.mock.method(console, 'log', () => {}); };
const printer = (exec, options) => submitPdf({ pdfPath: 'a.pdf', targetPrinter: 'P', options, sumatraPath: 'main.exe', exec, findHelper: async () => 'helper.exe', windows: true, exists: () => true });

test('copies and two-sided are never dropped: the job fails instead', async t => {
  quiet(t);
  for (const options of [{ copies: 5 }, { copies: 1, duplex: true }]) {
    const calls = [];
    await assert.rejects(printer(async (file, args) => { calls.push([file, args]); throw new Error('bad setting'); }, options), /Could not print to "P" with these settings/);
    assert.deepEqual(calls.map(c => c[0]), ['main.exe', 'helper.exe']);
    for (const [, args] of calls) assert.ok(args.includes('-print-settings'));
  }
});

test('a print that ran out of time is never sent again', async t => {
  quiet(t);
  let calls = 0;
  await assert.rejects(printer(async () => { calls++; throw Object.assign(new Error('x'), { killed: true, signal: 'SIGTERM' }); }, { copies: 1 }), /not known whether it printed/);
  assert.equal(calls, 1);
});

test('the backup engine keeps the settings, and a plain page may still use the simple path', async t => {
  quiet(t);
  const seen = [];
  assert.equal(await printer(async (file, args) => { seen.push(args); if (file === 'main.exe') throw new Error('no'); }, { copies: 3, duplex: true, color: 'color' }), 'sumatrapdf-portable');
  assert.ok(seen.at(-1).includes('color,duplex,3x,paper=A4,fit'));
  assert.equal(await printer(async (file, args) => { if (args.includes('-print-settings')) throw new Error('no'); }, { copies: 1 }), 'sumatrapdf-simple');
});

test('discovery stays on the PC\'s own private networks and skips virtual adapters', () => {
  const v4 = address => [{ address, family: 'IPv4', internal: false }];
  const subnets = localPrinterSubnets({ 'Wi-Fi': v4('192.168.1.7'), 'vEthernet (WSL)': v4('172.20.0.1'), Mobile: v4('100.70.1.2'), Public: v4('8.8.8.8'), Loopback: [{ address: '127.0.0.1', family: 'IPv4', internal: true }] });
  assert.deepEqual(subnets.map(s => s.prefix), ['192.168.1']);
});

test('discovery reports what answered, with the model when the printer gives one', async () => {
  const tried = new Set();
  const result = await discoverNetworkPrinters({
    subnets: [{ prefix: '192.168.1', own: new Set(['192.168.1.7']) }],
    open: async (ip, port) => { tried.add(ip); return (ip === '192.168.1.50' && port === 631) || (ip === '192.168.1.9' && port === 9100); },
    model: async () => 'Brother DCP-T820DW'
  });
  assert.equal(result.checked, 253);
  assert.equal(tried.size, 253);
  assert.ok(!tried.has('192.168.1.7'));
  assert.deepEqual(result.printers.map(p => [p.ip, p.model, p.manufacturer]), [['192.168.1.9', null, null], ['192.168.1.50', 'Brother DCP-T820DW', 'Brother']]);
});

test('the IPP model question works against a real HTTP exchange and survives nonsense', async t => {
  const attr = (tag, name, value) => { const b = Buffer.alloc(5 + name.length + value.length); b[0] = tag; b.writeUInt16BE(name.length, 1); b.write(name, 3); b.writeUInt16BE(value.length, 3 + name.length); b.write(value, 5 + name.length); return b; };
  const reply = Buffer.concat([Buffer.from([1, 1, 0, 0, 0, 0, 0, 1, 1]), attr(0x47, 'attributes-charset', 'utf-8'), Buffer.from([4]), attr(0x41, 'printer-make-and-model', 'HP LaserJet M404'), Buffer.from([3])]);
  let asked;
  const server = createServer((req, res) => { const parts = []; req.on('data', d => parts.push(d)).on('end', () => { asked = Buffer.concat(parts); res.end(reply); }); }).listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  t.after(() => server.close());
  assert.equal(await askIppModel('127.0.0.1', { port: server.address().port }), 'HP LaserJet M404');
  assert.equal(asked.readUInt16BE(2), 0x0b, 'Get-Printer-Attributes, which never prints');
  assert.equal(parseIppModel(Buffer.from('not ipp at all, just text')), null);
  assert.equal(parseIppModel(Buffer.alloc(0)), null);
});

test('Bluetooth and COM ports are not called USB', () => {
  assert.equal(classifyConnection({ name: 'Canon', port: 'BTH001' }).kind, 'bluetooth');
  assert.equal(classifyConnection({ name: 'Receipt', port: 'COM4:' }).kind, 'serial');
  assert.equal(classifyConnection({ name: 'HP', port: 'USB001' }).kind, 'usb');
});

test('the Printers page can wait for a command sent to another computer', async () => {
  const { runRelayCommand } = await import('../public/printer-connect.js');
  const answers = [{ state: 'pending' }, { state: 'done', result: { ok: 1 } }];
  const api = async path => path.endsWith('/command') ? { id: 'c1' } : answers.shift();
  assert.deepEqual(await runRelayCommand(api, 'pc-1', 'scan'), { ok: 1 });
  await assert.rejects(runRelayCommand(async path => path.endsWith('/command') ? { id: 'c2' } : { state: 'failed', error: 'Printer is off' }, 'pc-1', 'scan'), /Printer is off/);
});
