import { starter, oldMill } from '../src/project/starter';
import { encode } from '../src/engine/world';

let pattern =
  '<svg xmlns="http://www.w3.org/2000/svg" width="192" height="128"><rect width="192" height="128" fill="#fff"/>';
for (let i = 1; i <= 1600; i++) {
  const x = Math.floor((Math.sin(i * 371) + 1) * 96),
    y = (i * 31) % 128;
  pattern += '<path d="M' + x + ' ' + y + 'l3 1 -2 1Z" fill="#e3e3e3"/>';
}
const fieldSvg = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(pattern + '</svg>');

const amberwind = starter();
amberwind.id = 'amberwind';
amberwind.library.images['field.svg'] = fieldSvg;
await Bun.write('public/starter.inkforge', encode(amberwind));

const mill = oldMill();
mill.id = 'mill';
mill.library.images['field.svg'] = fieldSvg;
await Bun.write('public/mill.inkforge', encode(mill));
