// Numeric GPU checks, needs a photo named 'xt3' (see pull.mjs): node run.mjs <px dir> checks.mjs <out dir>
// Expect: export = thumbnail exactly, slider ticks redraw only 'main' (plus 'glow' when used), flat round trip < 1/255, identical picture after a lost context.
export default async ({page})=>{
 const r = await page.evaluate(async ()=>{
  const out=[], E=H.normalizeEdit, S={format:'jpeg',quality:90,colorSpace:'srgb',bits:8,resize:{mode:'longEdge',value:900,noUpscale:true},sharpen:'none',sharpenAmount:'standard'}
  const diff=(a,na,b,nb,n)=>{let m=0,s=0;for(let i=0;i<n;i++)for(let k=0;k<3;k++){const d=Math.abs(a[i*na+k]-b[i*nb+k]);m=Math.max(m,d);s+=d}return `max ${m} mean ${(s/n/3).toFixed(3)}`}
  await H.load('xt3','preview')
  const full={basic:{contrast:20,highlights:-60,shadows:40,clarity:30,dehaze:20,texture:20},effects:{grain:{amount:40},vignette:{amount:-30},halation:40,bloom:30},detail:{noise:{luminance:30,color:30}},look:{id:'classic-chrome',amount:100},transform:{vertical:10},crop:{cx:.5,cy:.5,w:.8,h:.8,angle:4,aspect:null},
   masks:[{id:'a',enabled:true,name:'',invert:false,amount:100,components:[{id:'r',op:'add',invert:false,shape:{type:'radial',cx:.5,cy:.5,rx:.2,ry:.2,angle:0,feather:.5}}],adjust:{exposure:1}}]}
  for(const [n,ed] of [['default',{}],['everything',full]]){const e=E(ed);const a=await H.engine.renderExport(e,S),b=H.engine.renderToRGBA(e,900);out.push(`export vs thumb ${n}: ${a.width}x${a.height} ${b.width}x${b.height} `+diff(a.data,3,b.data,4,a.width*a.height))}
  // canvas at the same scale
  {const e=E(full),o=H.engine.outputSize(e),z=900/Math.max(o.width,o.height),b=H.engine.renderToRGBA(e,900);H.engine.render(e,{width:b.width,height:b.height,zoom:z,cx:.5,cy:.5});const c=document.createElement('canvas');c.width=b.width;c.height=b.height;const x=c.getContext('2d',{colorSpace:'srgb'});x.drawImage(H.engine.canvas??document.querySelector('canvas'),0,0);out.push('canvas vs thumb: '+diff(x.getImageData(0,0,c.width,c.height).data,4,b.data,4,b.width*b.height))}
  // 16-bit & spaces
  for(const cs of ['srgb','display-p3','adobe-rgb']){const e=E({});const a=await H.engine.renderExport(e,{...S,bits:16,colorSpace:cs}),b=await H.engine.renderExport(e,{...S,colorSpace:cs});let m=0,mx=0;for(let i=0;i<a.data.length;i++){m=Math.max(m,Math.abs(a.data[i]/257-b.data[i]));mx=Math.max(mx,a.data[i])}out.push(`${cs}: 16 vs 8 bit max ${m.toFixed(2)}, peak ${mx}, px ${[...b.data.slice(300000,300003)]}`)}
  // dirty tracking
  const v={width:640,height:427,zoom:.1,cx:.5,cy:.5}; H.engine.render(E(full),v); const p=JSON.stringify(H.engine.lastRun)
  H.engine.render(E({...full,basic:{...full.basic,exposure:.3}}),v); out.push('all: '+p, 'slider: '+JSON.stringify(H.engine.lastRun)); H.engine.render(E({...full,basic:{...full.basic,exposure:.3}}),v); out.push('same: '+JSON.stringify(H.engine.lastRun))
  const w={width:640,height:427,zoom:.1,cx:.5,cy:.5}; H.engine.render(E({...full,basic:{...full.basic,exposure:.3},wb:{mode:'custom',temp:7000,tint:0}}),w); out.push('wb: '+JSON.stringify(H.engine.lastRun))
  // pick + histogram
  const hs=H.engine.histogram(E({})); out.push('hist keys '+Object.keys(hs)); const pk=H.engine.pick(E({}),v,320,200); out.push('pick '+JSON.stringify(pk))
  // flat round trip
  const s2l=x=>x<=.04045?x/12.92:((x+.055)/1.055)**2.4
  H.synth(1024,512,(x,y)=>{const q=Math.floor(x*8)/7;return y<.5?[s2l(q),s2l(q),s2l(q)]:H.M.app3(H.M.SRGB_TO_WORK,[s2l(q),s2l(1-q),s2l(.5)])},{camToWork:null,xyzToCam:null,asShotMul:null,asShot:{temp:6504,tint:0}})
  {const a=await H.engine.renderExport(E({}),{...S,bits:16,resize:{mode:'none',value:0,noUpscale:true}});let g=0,c=0;for(let i=0;i<8;i++){const o=(128*1024+i*128+64)*3,p2=(384*1024+i*128+64)*3;g=Math.max(g,Math.abs(a.data[o]/65535-i/7));c=Math.max(c,Math.abs(a.data[p2]/65535-i/7),Math.abs(a.data[p2+1]/65535-(1-i/7)))}out.push(`flat round trip: grey err ${(g*255).toFixed(2)}/255 colour err ${(c*255).toFixed(2)}/255`)}
  // context loss
  await H.load('xt3','preview',{baselineEv:1}); const before=H.engine.renderToRGBA(E(full),500), cv=document.querySelector('canvas'), gl=cv.getContext('webgl2'), ext=gl.getExtension('WEBGL_lose_context'); ext.loseContext(); await new Promise(r=>setTimeout(r,200)); let threw=''; try{H.engine.render(E({}),v)}catch(x){threw=x.message}; ext.restoreContext(); await new Promise(r=>setTimeout(r,600)); const after=H.engine.renderToRGBA(E(full),500); out.push('context loss: '+(threw||'render while lost ok')+', after '+diff(before.data,4,after.data,4,before.width*before.height)+' glerr '+gl.getError())
  return out })
 console.log(r.join('\n'))
}
