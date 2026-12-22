import {Box3,Vector3} from 'three'
import {SceneData} from '../../../src/engine/scene'
import {carve} from '../../../src/engine/dungeon'
import type {Zone} from '../../../src/engine/world'
import type {WorldSpaceConfig} from './permissions'
import {check} from './protocol'

export function validatePocket(z:Zone,space:WorldSpaceConfig,scene=new SceneData(z.entities)){
 const p=space.pocket
 if(!p)return
 const {limits,bounds}=space
 check(bounds&&z.terrain.width<=p.extent&&z.terrain.depth<=p.extent,'Terrain exceeds bounds')
 check(z.terrain.heights.every(y=>y>=bounds.min.y&&y<=bounds.max.y),'Height outside bounds')
 check(!Object.keys(z.scripts).length&&!z.libraryRefs?.length&&!z.rpg&&!z.ai&&!Object.keys(z.imports??{}).length,'Pocket content cannot import code or libraries')
 check(new TextEncoder().encode(JSON.stringify([z.library,z.assets,z.prefabs])).length<=(limits.maxAssetBytes??2097152),'Resource budget exceeded')
 check(scene.nodes.size<=limits.entities,'Pocket entity quota exceeded')
 const allowed=new Box3(new Vector3().copy(bounds.min),new Vector3().copy(bounds.max))
 let sections=0
 for(const e of scene.nodes.values()){
 const m=scene.world.get(e.id)!,scale=m.getMaxScaleOnAxis()
 check(Number.isFinite(scale)&&scale>0&&scale<=limits.scale,'Scale limit exceeded')
 check(!e.scripts.length&&!e.wires.length&&!e.npc&&!e.ai&&!e.transfer&&!e.interactions?.length&&!e.interactive&&!e.faction,'Runtime behaviour disabled in pockets')
 check(!e.mesh||Object.hasOwn(z.assets,e.mesh),'Unapproved mesh')
 check(!e.prefab||z.prefabs[e.prefab]?.nodes.some(n=>n.id===e.template),'Unknown prefab')
 const radius=Math.max(e.collider??0,e.trigger??0)
 check(Number.isFinite(radius)&&radius>=0,'Invalid radius')
 const box=new Box3(new Vector3().setScalar(-radius),new Vector3().setScalar(radius))
 if(e.solid){
 const {width,height,depth}=e.solid
 box.union(new Box3(new Vector3(-width/2,-height,-depth/2),new Vector3(width/2,0,depth/2)))
 }
 if(e.dungeon){
 sections+=e.dungeon.sections.length
 check(p.allowGeometry&&sections<=p.sections,'Dungeon section limit exceeded')
 const mesh=carve(e.dungeon);mesh.computeBoundingBox();box.union(mesh.boundingBox!);mesh.dispose()
 }
 check(allowed.containsBox(box.applyMatrix4(m)),'Outside pocket bounds')
 }
 check(JSON.stringify(z.entities).length<=1024*1024,'Scene data budget exceeded')
}
