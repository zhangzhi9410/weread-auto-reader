'use strict';
// Dependency-free PNG encoder for the extension's small book icon.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const out = path.join(__dirname, '../weread-auto-reader/icons');
fs.mkdirSync(out, {recursive:true});
function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit=0; bit<8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const name = Buffer.from(type);
  const head = Buffer.alloc(4); head.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([name,data])));
  return Buffer.concat([head,name,data,crc]);
}
for (const size of [16,48,128]) {
  const rows = Buffer.alloc((size*4+1)*size);
  for (let y=0; y<size; y++) for (let x=0; x<size; x++) {
    const u=(x+.5)/size,v=(y+.5)/size;
    let color=[43,112,82,255];
    const dx=Math.max(.19-u,0,u-.81),dy=Math.max(.19-v,0,v-.81);
    if (Math.hypot(dx,dy)>.17) color=[0,0,0,0];
    if (u>.24 && u<.76 && v>.24 && v<.76) color=[244,248,232,255];
    if (u>.48 && u<.52 && v>.24 && v<.79) color=[43,112,82,255];
    if (((u>.29&&u<.43)||(u>.57&&u<.71)) && [0.36,0.46,0.56].some(line=>Math.abs(v-line)<.012)) color=[113,158,126,255];
    const offset=y*(size*4+1)+1+x*4;
    for (let i=0;i<4;i++) rows[offset+i]=color[i];
  }
  const header=Buffer.alloc(13);header.writeUInt32BE(size);header.writeUInt32BE(size,4);header[8]=8;header[9]=6;
  fs.writeFileSync(path.join(out,`icon${size}.png`),Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),chunk('IDAT',zlib.deflateSync(rows)),chunk('IEND',Buffer.alloc(0))]));
}
console.log('Generated extension icons: 16, 48, 128 px');
