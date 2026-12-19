const assert = require('node:assert/strict')
const vm = require('node:vm')
const ts = require('typescript')
const {chunk,digest} = require('./codex-api-split-native-fixture.cjs')

function projectModules(packagePath) {
  const records = new Map()
  for (const [file,expected,list] of [
    ['base','b42a14ccab59f1085cb245ed4e2e16ea5e1371b6ff30179748159243699f83b9','HI9o CiYY I3ol N2rm yJ6f ZIaK E7Ps hu8h wS3P'],
    ['common','9642b50dd1fb819b4d545314adf9d2d6a161f9b03c4fa37a2aff0ebcbf22f980','FHI1 s7KD bnxy gBBO McRt d6Ff'],
    ['mode','e5db2a420c0fe2d8393d951d0c1d65c77c6f4557f275ef980ff900b99c568aab',
      'm6mh Ez5p Wbxh qj4H ndjw XsHM XyS0 DZgh pSzu cpC0 V0vl DVsG UxLy sHm2 gLQa WVuR pQ7w RFDv r8w8 Rrp3 Pfrd dPHU YTFQ wHcA XNy1 tCrR lekg dbK8 sBkT YaGx'],
    ['542862.b35bb807ef','807b183ffdb7311783a892b3692d80013c15fd6b138fe2edb5c99e4310c595e2','tQ31'],
  ]) {
    const modules = chunk(packagePath,file)
    assert.equal(digest(modules.values().next().value.tree.text),expected,'unreviewed project chunk ' + file)
    for (const id of list.split(' ')) {
      assert.ok(!records.has(id) && modules.has(id),'unique native project factory ' + id)
      records.set(id,modules.get(id))
    }
  }
  return records
}

// Synthetic peripheral inputs represent an ordinary local-only workspace.
// All catalog/membership queries, grouping, final sidebar keys and visibility
// are computed by the pinned installed selectors above.
function configure({registry,cache,records,descriptor,constant,primitive,keys,entryMap}) {
  const cached = id => registry.c[id].exports
  const computed = run => descriptor('computed',run)
  const parameter = run => descriptor('parameterized',run)
  const graph = {derived$:(_,read)=>read(),signal$:(_,value)=>value}
  const empty = constant([]), disabled = constant(false), absent = constant(undefined)
  cache('PsLZ',{createContext:value=>({value})})
  cache('RqCy',{l:(_,read)=>computed(ctx=>read(graph,ctx)),Q:(_,read)=>parameter((arg,ctx)=>read(graph,arg,ctx)),
    E:(_,read)=>primitive.vP(_,ctx=>read(graph,ctx)),R:primitive.RD})
  cache('fo2r',{u:primitive.un,i:primitive.i1,L:primitive.vP,O:primitive.vU,B:primitive.RD,T:primitive.T1})
  for (const id of ['t7me','tRL3','YYs9','G5p6','jAnS','YH6k','xHBh','DD2M','CTj1','ekLq','AzgD','Jn9C','j7oU',
    'OAVU','kjzf','EC5C','hiYt','wVX4','lA88','hsIu','btvb','r4QU','QmkR','w7E5','Kwur','xIH4','VDGE']) cache(id,{})
  delete registry.c.d6Ff
  cache('n8y9',{V:key=>key.startsWith('client-new-thread:')})
  cache('kK0d',{N:path=>/^[a-zA-Z]:/.test(path),c:value=>value,j:()=>false})
  cache('NntY',{Y:value=>value,n:()=>null})
  cache('V6fH',{N:constant({local:new Set()})})
  const aliases = (id,map) => {
    const values=cached(id)
    cache(id,{...values,...Object.fromEntries(Object.entries(map).map(([key,old])=>[key,values[old]]))})
  }
  aliases('kfGJ',{f:'fI'});aliases('Nwp9',{m:'m3',K:'Kn',A:'Ay'});aliases('kpIY',{T:'TB',j:'jx'})
  aliases('xS4d',{E:'EP',Z:'Zr'});aliases('ywWc',{N:'N8',K:'Kd'});aliases('kX0Q',{t:'tQ',k:'k$'})
  aliases('mNN5',{G:'Gs'});aliases('AzNg',{R:'Rn',x:'xX'});aliases('j9xU',{H:'Hn'});aliases('kx7U',{k:'kj',o:'oX'})
  aliases('EDyN',{i:'ic',w:'we'});aliases('B1od',{B:'Bf'});aliases('nlNF',{x:'x2'});aliases('VNGl',{H:'Hx'})
  aliases('Og9d',{l:'lI',t:'t6',Y:'YT'});aliases('cuMn',{Z:'Z_'});aliases('Yf5O',{C:'Cg'});aliases('UlKW',{H:'Hy'})
  aliases('bLNn',{J:'JL',x:'xo',k:'kf',N:'NK'});aliases('H5Jz',{e:'Rk'});aliases('V3rO',{n:'nu'})
  const byKey = (get,selected) => selected.map(key=>entryMap().get(key))
  cache('r6TF',{e:empty,A:computed(keys),T:computed(keys),K:byKey,u:(get,key)=>entryMap().get(key)?.recency??0,
    q:(_,id)=>id,d:()=>false,k:(_,key,attention)=>attention,S:computed(()=>({byKey:entryMap()})),X:value=>value})
  cache('N42N',{b:cached('N42N').bd,R:byKey,M:computed(entryMap)})
  cache('SPnB',{...cached('SPnB'),V:cached('SPnB').chatGptAuthenticatedAccountId$})
  cache('Biv6',{y:parameter(()=>'connected'),Ai:constant(new Set())})
  cache('B55N',{y:parameter(()=>'connected'),E:empty});cache('PhR6',{D:empty})
  cache('rljs',{y:parameter(()=>'connected'),L:absent});cache('PIwo',{b:disabled,g:constant('disabled')})
  cache('u4MG',{w:()=>false});cache('OM3m',{O:disabled});cache('Gzmn',{Y:(_,run)=>run(),B:(_,run)=>run()})
  cache('kDLR',{U:empty});cache('s6JJ',{e:absent});cache('e1xH',{pagesEnabled$:disabled,G:constant('disabled')})
  cache('tPDa',{P:empty,y:empty});cache('tSEg',{V:({pathname})=>pathname})
  cache('jFzS',{s:disabled,K:empty,p:empty,$:constant({sections:[]})});cache('XRI6',{e:constant(null)})
  cache('vcr8',{j:constant(new Map())});cache('hlkZ',{jq:empty});cache('vnSu',{$:empty});cache('Kfs1',{_:empty})
  cache('cKL0',{W:constant(new Set()),B:constant(new Set())});cache('MsHg',{B:disabled,_:empty});cache('Ro2M',{l:empty})
  cache('kkgo',{M:()=>null})
  cache('gx4u',{I:(name,args)=>[name,args]})
  cache('XoNV',(values,other)=>values.filter(item=>!other.includes(item)))
  cache('iNGw',(source,fn)=>Object.fromEntries(Object.entries(source||{}).map(([key,value])=>[fn(key),value])))
  cache('HVBu',run=>{let done=false,value;return (...args)=>{if(!done){value=run(...args);done=true}return value}})
  cache('pkoC',(values,fn)=>[values.filter(fn),values.filter(item=>!fn(item))])
  cache('jhvY',value=>value==null||Object.keys(value).length===0)
  cache('wUNx',(values,get)=>values.toSorted((a,b)=>get(a)-get(b))[0])
  cache('HFi9',(items,key)=>items.reduce((groups,item)=>{(groups[typeof key==='function'?key(item):item[key]]??=[]).push(item);return groups},{}))
  const module = records.get('wS3P')
  const helper = name => {
    const functions = module.node.body.statements.filter(n=>ts.isFunctionDeclaration(n)&&n.name?.text===name)
    assert.equal(functions.length,1,'native path helper '+name)
    return vm.runInThisContext('(function(to){return ('+functions[0].getText()+')})')(registry('bnxy'))
  }
  const keysModule=registry('HI9o'), membership=registry('CiYY'), worktrees=registry('yJ6f')
  cache('wS3P',{...cached('wS3P'),h6:keysModule.Q,R4:keysModule.y,WM:membership.D,PO:membership.M,
    iJ:membership.b,s5:membership.R,Bj:registry('I3ol').K,uL:registry('E7Ps').J,
    fq:helper('nt'),nq:helper('nr'),nv:helper('rX'),qP:registry('N2rm').Z,AD:worktrees.n,Np:worktrees.Y,
    tH:{THREAD_SORT_KEY:'thread-sort-key'},pr:{safeParse:()=>({success:false})},pN:'~',zM:value=>value})
}
module.exports = {projectModules,configure}
