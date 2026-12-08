import assert from 'node:assert/strict';
import {deliverChatModel} from '../../src/server/diagnosis/chat_model_delivery.js';
let cases=0;
async function run(changes,check){
  let out='',calls=0;
  const r=await deliverChatModel({
    stream:async()=>['OK'],consume:async(s,emit)=>{for(const x of s)emit(x)},
    generate:async()=>{calls++;return 'fallback'},emit:x=>out+=x,
    ...changes
  });
  check(r,out,calls);cases++;
}
await run({},(r,o,c)=>{assert.equal(r.mode,'stream');assert.equal(o,'OK');assert.equal(c,0)});
await run({stream:async()=>[]},(r,o,c)=>{assert.equal(o,'fallback');assert.equal(c,1)});
await run({stream:async()=>{throw new Error('empty')}},(r,o,c)=>{assert.equal(o,'fallback');assert.equal(c,1)});
await run({mode:'nonstream',stream:async()=>{assert.fail('stream called')}},(r,o,c)=>{assert.equal(o,'fallback');assert.equal(c,1)});
await run({consume:async(s,emit)=>{emit('partial');throw Error('broken')}},(r,o,c)=>{assert.equal(o,'partial');assert.equal(c,0);assert.equal(r.incomplete,true)});
await run({isClosed:()=>true},(r,o,c)=>{assert.equal(o,'');assert.equal(c,0)});
await assert.rejects(deliverChatModel({stream:async()=>{throw Object.assign(Error('forbidden'),{response:{status:403}})},generate:async()=>assert.fail('retry auth failure'),consume:()=>{},emit:()=>{}}),/forbidden/);cases++;
console.log(cases+' model delivery tests passed');
