import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

const source = await readFile(new URL('../patches/routes.js', import.meta.url), 'utf8');
// Replace only dependency imports from the unavailable upstream database/service.
const code = source
  .replace('import { networkInterfaces } from "node:os";',
    'const networkInterfaces = () => ({eth0:[{address:"192.0.2.51", mac:"02:00:00:00:00:51", cidr:"192.0.2.51/24"}]});')
  .replace(/^import .*from "\.\.\/\.\.\/db\/database\.js";$/m,
    'const getStreamById = (db,id) => db.find(s => s.id === id); const listStreams = db => db;')
  .replace(/^import .*from "\.\.\/streams\/service\.js";$/m,
    'const getPlaybackUrl = () => "unused"; const serializeStream = s => s;');
const {registerOnvifRoutes} = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
const ip = '192.0.2.51';
const id = '00000000-0000-4000-8000-000000000001';
const routes = new Map();
const app = {
    db: [{id, active:true, name:'Snapmaker U1', onvif:{model:'U1', name:'Snapmaker U1'}}],
    config: {appRole:'worker', workerStreamId:id, baseUrl:'http://'+ip, onvifPassword:null},
    log: {warn(){}},
    get(path, fn){ routes.set('GET '+path, fn); },
    post(path, fn){ routes.set('POST '+path, fn); },
};
await registerOnvifRoutes(app);
function reply() {
  return {statusCode:200, payload:null, headers:{}, code(n){this.statusCode=n;return this;},
    type(t){this.contentType=t;return this;}, header(k,v){this.headers[k]=v;return this;},
    send(v){this.payload=v;return this;}};
}
async function soap(service, action) {
  const r=reply();
  await routes.get('POST /onvif/'+service+'_service')({headers:{},body:'<s:Body><'+action+'/></s:Body>'},r);
  assert.equal(r.statusCode,200);
  return r.payload;
}
test('identity and clock', async()=>{
  assert.match(await soap('device','GetDeviceInformation'), /<tds:Manufacturer>Snapmaker</);
  assert.match(await soap('device','GetSystemDateAndTime'), /<tt:UTCDateTime>/);
});
test('advertises actual NIC IP and MAC', async()=>{
  const xml=await soap('device','GetNetworkInterfaces');
  assert.ok(xml.includes('<tt:Address>'+ip+'</tt:Address>'));
  assert.match(xml, /<tt:HwAddress>([0-9a-f]{2}:){5}[0-9a-f]{2}<\/tt:HwAddress>/i);
});
test('profile and advertised endpoints', async()=>{
  const xml=await soap('media','GetProfiles');
  assert.match(xml, /<tt:Encoding>H264</);
  assert.match(xml, /<tt:Width>1280</);
  assert.match(xml, /<tt:Height>720</);
  assert.match(xml, /<tt:FrameRateLimit>5</);
  assert.ok((await soap('media','GetStreamUri')).includes('rtsp://'+ip+':8554/camera'));
  assert.ok((await soap('media','GetSnapshotUri')).includes('http://'+ip+'/onvif/snapshot'));
});
test('snapshot uses configured URL and returns real JPEG', async()=>{
  const saved=globalThis.fetch;
  process.env.SNAPSHOT_URL='http://example.test/camera.jpg';
  globalThis.fetch=async url=>{
    assert.equal(url,process.env.SNAPSHOT_URL);
    return {ok:true,arrayBuffer:async()=>Uint8Array.from([255,216,1,2]).buffer};
  };
  try {
    const r=reply();
    await routes.get('GET /onvif/snapshot')({headers:{}},r);
    assert.equal(r.statusCode,200);
    assert.equal(r.contentType,'image/jpeg');
    assert.deepEqual(r.payload,Buffer.from([255,216,1,2]));
  } finally { globalThis.fetch=saved; delete process.env.SNAPSHOT_URL; }
});
