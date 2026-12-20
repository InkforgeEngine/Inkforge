import { starter } from '../src/project/starter';
import { encode } from '../src/engine/world';
const zone = starter();
zone.id = 'amberwind';
let pattern =
  '<svg xmlns="http://www.w3.org/2000/svg" width="192" height="128"><rect width="192" height="128" fill="#fff"/>';
for (let i = 1; i <= 1600; i++) {
  const x = Math.floor((Math.sin(i * 371) + 1) * 96),
    y = (i * 31) % 128;
  pattern += '<path d="M' + x + ' ' + y + 'l3 1 -2 1Z" fill="#e3e3e3"/>';
}
zone.library.images['field.svg'] =
  'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(pattern + '</svg>');
await Bun.write('public/starter.inkforge', encode(zone));
