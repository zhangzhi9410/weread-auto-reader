const {test} = require('node:test');
const assert = require('node:assert/strict');
const {DEFAULTS, sanitize, migrate, newState, advance} = require('../weread-auto-reader/core.js');
const view = (patch={}) => ({ready:true, loading:false, blocked:false, hidden:false, chapterKey:'a', viewport:900, atBottom:false, hasNext:true, ...patch});
function scenario(options={}) {
  const state = newState();
  const settings = sanitize(options);
  return {state, step:(now, patch={}, delta=100)=>advance(state,view(patch),settings,now,delta)};
}

test('settings recover corrupt stored values and bound numeric ranges',()=>{
  assert.deepEqual(sanitize(null),DEFAULTS);
  assert.deepEqual(sanitize({mode:'bad',speed:-20,pageInterval:'999',chapterWait:NaN,autoNext:'no',stopAfter:Infinity}),{...DEFAULTS,speed:5,pageInterval:120});
  assert.equal(sanitize({pauseHidden:false}).pauseHidden,false);
});
test('starts at current position, waits for stable chapter, then scrolls by elapsed time',()=>{
  const s=scenario({speed:40});
  assert.equal(s.step(0).kind,'wait');
  assert.equal(s.step(1100).kind,'wait');
  assert.equal(s.step(1300,{},100).amount,4);
  assert.equal(s.step(2300,{},10000).amount,10,'long throttled frames cannot jump far');
});
test('paged mode waits for first screen and retains 18 percent overlap',()=>{
  const s=scenario({mode:'page',pageInterval:10});
  s.step(0);
  assert.equal(s.step(9000).kind,'wait');
  assert.equal(s.step(10000).amount,738);
  assert.equal(s.step(10100).kind,'wait');
  assert.equal(s.step(20000).kind,'scroll');
});
test('bottom dwell cannot be bypassed and next is clicked only once',()=>{
  const s=scenario({chapterWait:3});
  s.step(0);s.step(1300,{atBottom:true});
  assert.equal(s.step(4200,{atBottom:true}).kind,'wait');
  assert.equal(s.step(4300,{atBottom:true}).kind,'next');
  assert.equal(s.step(4400,{atBottom:true}).kind,'wait');
  assert.equal(s.step(19400,{atBottom:true}).kind,'stop','failed click stops instead of retrying');
});
test('last screen in page mode gets a full reading interval',()=>{
  const s=scenario({mode:'page',pageInterval:15,chapterWait:2});
  s.step(0);s.step(1300,{atBottom:true});
  assert.equal(s.step(5000,{atBottom:true}).kind,'wait');
  assert.equal(s.step(16299,{atBottom:true}).kind,'wait');
  assert.equal(s.step(16300,{atBottom:true}).kind,'next');
});
test('scrolling away from the bottom resets chapter countdown',()=>{
  const s=scenario({chapterWait:2});
  s.step(0);s.step(1300,{atBottom:true});s.step(3200,{atBottom:false});
  assert.equal(s.step(3300,{atBottom:true}).kind,'wait');
  assert.equal(s.step(5300,{atBottom:true}).kind,'next');
});
test('changing chapter while loading never advances on the loading screen',()=>{
  const s=scenario({chapterWait:2});
  s.step(0);s.step(1300,{atBottom:true});s.step(3300,{atBottom:true});
  assert.equal(s.step(3400,{chapterKey:'b',loading:true,atBottom:true}).kind,'wait');
  assert.equal(s.step(10000,{chapterKey:'b',loading:true,atBottom:true}).kind,'wait');
  assert.equal(s.step(11000,{chapterKey:'b'}).kind,'wait');
  assert.equal(s.step(12300,{chapterKey:'b'}).kind,'scroll');
  assert.equal(s.state.pending,null);
});
test('disabled chapter navigation stops at the end',()=>{
  const s=scenario({autoNext:false,chapterWait:2});
  s.step(0);s.step(1300,{atBottom:true});
  assert.match(s.step(3300,{atBottom:true}).text,/自动切章已关闭/);
});
test('missing next button waits briefly then stops',()=>{
  const s=scenario({chapterWait:2});
  s.step(0);s.step(1300,{atBottom:true,hasNext:false});
  assert.equal(s.step(3300,{atBottom:true,hasNext:false}).kind,'wait');
  assert.equal(s.step(7300,{atBottom:true,hasNext:false}).kind,'stop');
});
test('an in-chapter section turns the page once and resumes in the same chapter',()=>{
  const s=scenario({chapterWait:2});
  s.step(0);
  s.step(1300,{atBottom:true,hasNext:false,hasNextSection:true,contentVersion:1});
  assert.equal(s.step(3300,{atBottom:true,hasNext:false,hasNextSection:true,contentVersion:1}).kind,'next-page');
  assert.equal(s.step(3400,{atBottom:true,hasNext:false,hasNextSection:true,contentVersion:1}).kind,'wait');
  assert.equal(s.step(3500,{atBottom:false,hasNext:false,hasNextSection:false,contentVersion:2}).kind,'wait','new section gets a settling beat');
  assert.equal(s.step(4800,{atBottom:false,hasNext:false,hasNextSection:false,contentVersion:2}).kind,'scroll');
  assert.equal(s.state.chapterKey,'a');
});
test('a section page that never renders stops instead of clicking repeatedly',()=>{
  const s=scenario({chapterWait:2});
  s.step(0);s.step(1300,{atBottom:true,hasNext:false,hasNextSection:true,contentVersion:1});
  assert.equal(s.step(3300,{atBottom:true,hasNext:false,hasNextSection:true,contentVersion:1}).kind,'next-page');
  assert.equal(s.step(18301,{atBottom:true,hasNext:false,hasNextSection:true,contentVersion:1}).kind,'stop');
});
test('section turns are independent from the auto-next-chapter preference',()=>{
  const s=scenario({autoNext:false,chapterWait:2});
  s.step(0);s.step(1300,{atBottom:true,hasNext:false,hasNextSection:true,contentVersion:1});
  assert.equal(s.step(3300,{atBottom:true,hasNext:false,hasNextSection:true,contentVersion:1}).kind,'next-page');
});
test('a hidden tab does not navigate or consume active reading time',()=>{
  const s=scenario({pauseHidden:true});s.step(0);const before=s.state.activeMs;
  assert.equal(s.step(15000,{hidden:true,atBottom:true},15000).kind,'wait');
  assert.equal(s.state.activeMs,before);
});
test('background reading is enabled by default and keeps its configured speed',()=>{
  const s=scenario({speed:40});s.step(0);
  assert.equal(s.step(1500,{hidden:true},1000).amount,40);
  assert.equal(s.step(2500,{hidden:true},1000).amount,40);
});
test('background reading bounds a long delayed pulse without jumping chapters',()=>{
  const s=scenario({speed:40});s.step(0);
  assert.equal(s.step(60000,{hidden:true},60000).amount,60);
});
test('v1 settings enable background mode once and preserve reading parameters',()=>{
  const migrated=migrate({speed:70,mode:'page',pageInterval:25,pauseHidden:true});
  assert.equal(migrated.pauseHidden,false);assert.equal(migrated.speed,70);
  assert.equal(migrated.pageInterval,25);assert.equal(migrated.settingsVersion,2);
  assert.equal(migrate({...migrated,pauseHidden:true}).pauseHidden,true,'later explicit pause choice survives restart');
});
test('background page mode advances after its interval and can switch chapters',()=>{
  const s=scenario({mode:'page',pageInterval:2,chapterWait:2});
  s.step(0,{hidden:true});
  assert.equal(s.step(2000,{hidden:true},1000).kind,'scroll');
  assert.equal(s.step(3000,{hidden:true,atBottom:true},1000).kind,'wait');
  assert.equal(s.step(5000,{hidden:true,atBottom:true},1000).kind,'next');
});
test('paywalls and dialogs stop without navigation',()=>{
  const s=scenario();s.step(0);
  assert.equal(s.step(1300,{blocked:true,atBottom:true}).kind,'wait');
  assert.equal(s.step(2400,{blocked:true,atBottom:true}).kind,'stop');
});
test('loading timeout stops even with a next button',()=>{
  const s=scenario();
  assert.equal(s.step(0,{loading:true}).kind,'wait');
  assert.equal(s.step(25001,{loading:true}).kind,'stop');
});
test('configured stop timer ends the session before further movement',()=>{
  const s=scenario({stopAfter:1});s.step(0);s.state.activeMs=60000;
  assert.match(s.step(1000).text,/定时阅读已结束/);
});
test('long throttled tick still reaches the configured stop time',()=>{
  const s=scenario({stopAfter:1,pauseHidden:false});s.step(0);
  assert.equal(s.step(60100,{hidden:true},60000).kind,'stop');
});
test('same-chapter reload resets final-screen dwell',()=>{
  const s=scenario({mode:'page',pageInterval:2,chapterWait:2});
  s.step(0,{atBottom:true});s.step(1200,{atBottom:true});
  s.step(1500,{atBottom:true,loading:true});
  assert.equal(s.step(6500,{atBottom:true}).kind,'wait');
  assert.equal(s.step(7800,{atBottom:true}).kind,'wait');
  assert.equal(s.step(9799,{atBottom:true}).kind,'wait');
  assert.equal(s.step(9800,{atBottom:true}).kind,'next');
});
test('same-chapter reload grants a full first screen interval',()=>{
  const s=scenario({mode:'page',pageInterval:3});s.step(0);s.step(1000,{loading:true});
  assert.equal(s.step(8000).kind,'wait');
  assert.equal(s.step(10999).kind,'wait');
  assert.equal(s.step(11000).kind,'scroll');
});
test('manually chosen chapter gets its own dwell',()=>{
  const s=scenario({mode:'page',pageInterval:5});s.step(0);s.step(5000);
  assert.equal(s.step(6000,{chapterKey:'manual'}).kind,'wait');
  assert.equal(s.step(10000,{chapterKey:'manual'}).kind,'wait');
  assert.equal(s.step(11000,{chapterKey:'manual'}).kind,'scroll');
});
