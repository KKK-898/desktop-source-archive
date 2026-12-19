const assert = require('node:assert/strict')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const asar = require('@electron/asar')
const {splitVersion, splitPath, chunk, reviewed, digest} = require('./codex-api-split-native-fixture.cjs')

function find(node, predicate, description) {
  const matches = []
  function visit(child) {
    if (predicate(child)) matches.push(child)
    ts.forEachChild(child, visit)
  }
  visit(node)
  assert.equal(matches.length, 1, description)
  return matches[0]
}
function pinned(node, expected) {
  const text = node.getText()
  assert.equal(digest(text), expected, 'installed native leaf ' + (node.name?.text || node.kind))
  return text
}
function evaluate(source, inputs) {
  const names = Object.keys(inputs)
  return vm.runInThisContext('(function(' + names + '){return (' + source + ')})')(...Object.values(inputs))
}
function bundle(source, id, deps = {}, globals) {
  const result = {}
  function req(name) {
    assert.ok(Object.hasOwn(deps, name), 'unreviewed native dependency ' + name)
    return deps[name]
  }
  req.j = '348410'
  req.n = value => () => value
  req.d = (target, getters, constants) => {
    for (const [name, get] of Object.entries(getters || {})) Object.defineProperty(target, name, {get})
    Object.assign(target, constants)
  }
  const factory = source.startsWith('function') ? source : '({' + source + '})[' + JSON.stringify(id) + ']'
  const execute = globals ? vm.runInNewContext('(' + factory + ')', globals) : vm.runInThisContext('(' + factory + ')')
  execute({}, result, req)
  return result
}

function splitOnboardingFixture(packagePath) {
  const version = JSON.parse(asar.extractFile(packagePath, 'package.json')).version
  assert.equal(version, splitVersion)
  const parse = (archive, file) => ts.createSourceFile(file, asar.extractFile(archive, file).toString(), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const main = file => parse(packagePath, path.join('.vite', 'build', file + '.js'))
  const web = file => parse(splitPath(packagePath), path.join('webview', 'assets', 'async', file + '.js'))
  const root = main('early-bootstrap')
  const host = main('early-bootstrap-134-f75aaaef5b525f28')
  const ownerTree = main('early-bootstrap-928-29a56f6095bb2ab4')
  const factory = (tree, id) => find(tree, n => ts.isMethodDeclaration(n) && n.name.text === id, 'native main factory ' + id)
  const literal = (tree, name) => find(tree, n => ts.isVariableDeclaration(n) && n.name.text === name && n.initializer && ts.isStringLiteral(n.initializer), 'native key ' + name).initializer.text
  const keys = factory(root, '22001')
  const enumValues = (tree, member) => {
    const object = find(tree, n => ts.isObjectLiteralExpression(n) && n.properties.some(p => p.name?.text === member), 'native enum ' + member)
    return Object.fromEntries(object.properties.map(p => {
      assert.ok(ts.isPropertyAssignment(p) && ts.isStringLiteral(p.initializer), 'literal owner key')
      return [p.name.text, p.initializer.text]
    }))
  }
  assert.match(keys.getText(), /h6:\(\)=>n4\.Q/)
  assert.match(keys.getText(), /n4=n\(8636\)/)
  const globalKeys = enumValues(factory(root, '8636'), 'OPEN_IN_TARGET_PREFERENCES')
  const tH = enumValues(keys, 'LAST_COMPLETED_ONBOARDING')
  const keyFn = find(keys, n => ts.isFunctionDeclaration(n) && n.name?.text === 'eS' && n.getText().includes('account-section-import-owner:'), 'section owner key')
  const tF = {h6: globalKeys, tH, JB: literal(keys, 'tU'), Rv: literal(keys, 'sh'), KT: literal(keys, 'c'),
    iT: vm.runInNewContext('(' + keyFn.getText() + ')'), R4: () => null}
  const x = bundle(pinned(factory(ownerTree, '78200'), 'a9bbcd535ddea6af78aa7ca35f84bdd89ab348de162c0bae3df9df6c86f4e6de'), '78200')
  const ownerModule = pinned(factory(ownerTree, '21930'), '064079556a9f32011137c95028f3995775b31f871fe6f05ea5b4aae6775a812b')
  const owner = bundle(ownerModule, '21930', {78335: require('node:crypto'), 22001: tF, 78200: x})
  const ownerClass = find(ownerTree, n => ts.isClassDeclaration(n) && n.members.some(m => m.name?.text === 'confirmContentOwner'), 'global state owner')
  pinned(ownerClass, '21d3f512ff9a77ee8addd2293958f08fcc23153819b50708e3bfcacfcde57f3a')
  const methods = (node, names) => '({' + names.map(name => {
    const found = node.members.filter(m => m.name?.text === name)
    assert.equal(found.length, 1, 'native ' + name)
    return found[0].getText()
  }).join(',') + '})'
  const ownerSource = methods(ownerClass, ['prepareForRenderer','needsRendererContentOwner','confirmRendererContentOwner',
    'confirmContentOwner','getOwnerAtom','storageKey','get','getStored','getPersistedAtom','setPersistedAtom',
    'set','writeValue','update','persistForKey','tracksDatabaseChanges'])
  const ownerFactory = factory(ownerTree, '79180')
  const eB = find(ownerFactory, n => ts.isFunctionDeclaration(n) && n.name?.text === 'eB', 'native object guard')
  const constants = (id, key) => find(factory(ownerTree, id), n => ts.isPropertyAssignment(n) && n.name.text === key && ts.isStringLiteral(n.initializer), 'native host key ' + key).initializer.text
  const ownerMethods = evaluate(ownerSource, {x, p:tF, R:owner, m:{U:constants('99790','U')}, j:{o:constants('62417','o')},
    ep:literal(ownerFactory, 'ep'), eA:literal(ownerFactory, 'eA'), eB:vm.runInThisContext('(' + eB.getText() + ')')})
  const rpc = bundle(pinned(factory(root, '57411'), '3324cdf3cd43611aa222e7ce80c1d7f7538ef1214cade083cf9827b3409701b0'), '57411')
  const rpcFacade = handlers => {
    class TestTarget extends rpc.T {}
    Object.assign(TestTarget.prototype, handlers)
    return new rpc.A(new TestTarget())
  }
  const hostClass = (name, hash) => {
    const node = find(host, n => ts.isClassDeclaration(n) && n.name?.text === name, 'native ' + name)
    pinned(node, hash)
    return node
  }
  const atomService = hostClass('eEg','9424f62f7923f809f76cbfda7d0879aae8e95c524db0fe3893f7d4d03ee17c28')
  const principalSource = pinned(find(host, n => ts.isFunctionDeclaration(n) && n.name?.text === 'Ay' && n.getText().includes('getBackendAuthSignal'), 'host principal resolver'),
    '650a2122ea0ce11d46d8730aa7302e9633690bc7b2f7fa8387875508af83fce0')
  const isTab = find(host, n => ts.isFunctionDeclaration(n) && n.name?.text === 'eEw' && n.getText().includes('startsWith(tF.JB)'), 'native tab prefix check')
  const native = evaluate(methods(atomService, ['read','update','activeSshArchives']), {Av:owner, tF, eEf:{y:constants('41283','y')},
    Ay:evaluate(principalSource, {}), eEw:evaluate(isTab.getText(), {tF})})
  const application = hostClass('eDt','6f99bd07eb99e9d004c06050b58ed3421df81c9007f4bc09acb7a3c840581e13')
  const delegate = hostClass('egl','6e2c4fbb91ab9774bccaa1279f5d21e0e1d7ada67fe69ffedb4f9c830194db91')
  assert.ok(host.text.includes('ego=new Set(Object.values(tF.h6))'))
  const ApplicationState = evaluate(application.getText(), {i0:rpc, tF})
  const StateDelegate = evaluate(delegate.getText(), {tF,ego:new Set(Object.values(globalKeys))})
  function nativeApplicationState(read, write) {
    const delegate = new StateDelegate({}, {get:read,set:write}, {})
    return new rpc.A(new ApplicationState(delegate))
  }
  const services = (catalog, assignments) => {
    const globals = {i0:rpc,tF:{...tF, CK:catalog, WM:assignments}}
    const ProjectCatalog = evaluate(hostClass('edc','50fa12fd3ee2d6d83917b0fe189155e83c74639de482878d19a7300936b9a8b4').getText(), globals)
    const eJp = evaluate(hostClass('eJp','b6222bbc24edd9b623480a42e513ad88ea07f19677cc9ba1f2c69442697e4b98').getText(), globals)
    const ThreadProjectAssignments = evaluate(hostClass('eJm','3a5ba432bc6feeaf9722bdf5e6c02bdbc4299ff3e21da20dfeb63f902a1e04b7').getText(), {...globals,eJp})
    return (state, read, write) => {
      const targets = {applicationState:new ApplicationState(new StateDelegate({}, {get:read,set:write}, {})),
        projectCatalog:new ProjectCatalog(read),threadProjectAssignments:new ThreadProjectAssignments(state,{})}
      return {targets,services:Object.fromEntries(Object.entries(targets).map(([name,target])=>[name,new rpc.A(target)]))}
    }
  }
  const preload = main('preload')
  const userAgent = find(preload, n => ts.isPropertyAssignment(n) && n.name.text === 'desktopUserAgent', 'native desktop version')
  const desktopUserAgent = vm.runInNewContext('(' + userAgent.initializer.getText() + ')', {ew:{appVersion:version},process:{platform:'win32',arch:'x64'},ec:{win32:'Windows NT 10.0'}})
  assert.ok(desktopUserAgent.startsWith('Codex Desktop/' + version + ' ('))
  const storeSource = reviewed(packagePath, 'common', 'kpIY', 'f212eb8cd39fa0b7b665543883ca0d16ac8aa0b08e207554207a1d3b04c2a677').source
  const route = chunk(packagePath, 'ui').get('DdoP').node
  const renderSource = pinned(find(route, n => ts.isFunctionExpression(n) && !n.parameters.length && n.getText().includes('backendOnboardingCompleted:'), 'native onboarding renderer'),
    '45be202cfa6ac422443dde9ef54b40b744a74c4e0926f62e708fa1d14442d49b')
  const gateNode = find(route, n => ts.isFunctionExpression(n) && n.parameters.length === 1 && ts.isObjectBindingPattern(n.parameters[0].name)
    && n.parameters[0].name.getText().includes('projectlessOnboardingCompleted:'), 'native route decision')
  const gate = vm.runInNewContext('(' + gateNode.getText() + ')')
  const redirect = bundle(reviewed(packagePath, 'ui', 'eX9b', '9fbe867a82f9ea5708c9d6691c8c87d1973ea79fa8f9405186016af08ac5a9b9').source,
    'eX9b',{wS3P:{qh:'/synthetic-exempt'},v9XN:{l:dest=>dest}},{URLSearchParams})
  const loginTree = web('867815.fd41fdb7ba')
  const callback = (tree, marker, expected) => pinned(find(tree, n => ts.isArrowFunction(n) && ts.isBlock(n.body) && n.getText().length<2600 && n.getText().includes(marker), 'native callback ' + marker), expected)
  const loginSource = callback(loginTree, 'let e=tc.trim();if(!e||tp', '7decec7ee1ea714d502471a52db964b3a7367a2eeb095350aa8c7d84ab043712')
  const gatewaySource = callback(loginTree, 'if(null==tS)return!0;e$.set(x.e,"connecting")', 'd24dfbd2a4a5799f9a822e1d13014c12c6989ebab51c7b0b23d3084d25774880')
  const completeSource = callback(web('159817.ff1aa96a90'), 'n.set(S.I,!0)', '2321235bc123abfb726987cde6178c0817668595f07e1c0ed833caeb87f68cb1')
  const atomDefs = reviewed(packagePath, '736851.b5fcb48660', 'bdDz','f7522e9fa4cc1d41befd367d51efd6be8b233c8c17c7fecaa7d55168867e1eff')
  const {O:atomsKey,W:ownerKey} = owner, completionKey=tH.PROJECTLESS_ONBOARDING_COMPLETED, timeKey=tH.LAST_COMPLETED_ONBOARDING
  const noEffect = () => {}
  const descriptors = bundle(atomDefs.source,'bdDz',{fo2r:{u:noEffect},OWtl:{u:'scope'},ndjw:{},Nwp9:{m:key=>key},jNDj:{F:completionKey,q:timeKey},Zbs9:{},Q24J:{}})
  const create = ({atoms={},previousOwner=null,syntheticOwner,principal=null,pendingAccountChange=null,globals={},deferPublishes=false}={}) => {
    const data = new Map(Object.entries(globals)), messages=[], pendingPublishes=[], publishes=[], navigation=[], loginRequests=[]
    if (Object.keys(atoms).length) data.set(atomsKey,{...atoms})
    if (previousOwner) data.set(ownerKey,owner.s(previousOwner))
    else if (syntheticOwner != null) data.set(ownerKey,syntheticOwner)
    const globalState = {state:data,changeListeners:new Map(),storedOwnerGeneration:0,
      markChanged:noEffect,persistDebounced:noEffect,queueGlobalStatePersistence:noEffect}
    Object.defineProperties(globalState,Object.getOwnPropertyDescriptors(ownerMethods))
    globalState.prepareForRenderer()
    const win = {electronBridge:{desktopUserAgent},localStorage:{length:0,getItem:()=>null,removeItem:noEffect}}
    const raw = bundle(storeSource,'kpIY',{SZCv:Object.is,xIER:{x:()=>({batch:fn=>fn()})},IqdP:{u:()=>({emit:noEffect})},M0rR:{u:()=>false},
      waIq:{m:()=>assert.fail('record update')},owEK:{U:'sidebar-custom-sections-v3'}},{window:win, setTimeout,clearTimeout})
    const persisted = {TB:raw.T,JQ:raw.J,jx:raw.j,cz:raw.c,Nj:raw.N,A2:raw.A,Ki:raw.K}
    const view = {isDestroyed:()=>false}
    const connection = {getBackendAuthSignal:()=>new AbortController().signal, getRequestAuthenticatedPrincipal:async()=>principal,
      getCachedAuthenticatedPrincipal:()=>principal,getPendingAccountChange:()=>pendingAccountChange,
      getAccount:async()=>({account:{type:principal?'chatgpt':'apiKey'}})}
    const handler = {...native, globalState,connections:{getConnection:()=>connection},windowManager:{excludedAtoms:noEffect,
      accountWindows:{generation:0,isCovered:()=>false,renderersWithoutAccountState:new Set()}},
      browserHostManager:{isPrimaryWindowPersistenceOwner:()=>true},broadcastPersistedAtomUpdate:(_,key,value)=>raw.J(key,value)}
    const publish = (key,value) => {
      publishes.push({key,value})
      if (deferPublishes) pendingPublishes.push({key,value})
      else handler.update(view,key,value)
    }
    const flushPublishes = () => {for (const {key,value} of pendingPublishes.splice(0)) handler.update(view,key,value)}
    raw.A({},publish)
    const hydrate = async () => {
      await handler.read(view, result=>messages.push(result))
      const {state}=messages.at(-1)
      raw.A(state,publish)
      raw.K('host')
      return state
    }
    const evaluate = (patch={})=>gate({auth:{authMethod:'apikey',hasChatGptToken:false,isLoading:false,requiresAuth:true},
      codexFeatureAccess:{status:'allowed'},isOnboardingContextFetched:true,projectlessOnboardingCompleted:raw.T(completionKey,false),
      forcedOverride:raw.T('electron:onboarding-override','auto')==='auto'?null:raw.T('electron:onboarding-override'),workspaceRootsData:{roots:[]},...patch})
    const render = (path='/welcome',patch={}) => {
      const location={pathname:path,search:'',hash:''}
      const read = key => ({override:raw.T('electron:onboarding-override','auto'),completed:raw.T(completionKey,false),
        roots:{isLoading:false,isPending:false,data:{roots:[]}},readiness:'ready',fetching:{isFetching:false},logReady:true})[key]
      const inputs={p:{c:size=>Array(size).fill(Symbol.for('react.memo_cache_sentinel'))},h:{useContext:()=>false,useEffect:noEffect,
        useLayoutEffect:noEffect,useRef:()=>({current:false}),useState:()=>[undefined,noEffect]},R:{g:()=>({get:read,set:noEffect,watch:()=>noEffect}),y:read},
        U:{u:'scope'},N:{YW:()=>location,Cs:noEffect,C:'Navigate',s:'Outlet'},et:{A:()=>({authMethod:'apikey',hasChatGptToken:false,requiresAuth:true,isLoading:false,...patch.auth})},
        x:{w:()=>({})},ac:{w:'context'},nm:{f:'gateway'},ap:{$:'bedrock'},av:'verification',ag:'fetching',ng:{m:'pending',Z:'readiness'},
        to:{d:()=>patch.featureAccess||{status:'allowed'}},nj:{P:'workspace',c:'switch'},nI:{w:()=>({data:null,isFetched:true,isLoading:false})},
        ab:{_:'override',I:'completed',$:'completed'},ax:{U:'timedOut'},D:{c:'logReady'},aI:{s:'initial'},na:{z:'roots'},a_:{N:'checking'},
        nS:{$:()=>'win32'},au:redirect,ad:{y:()=>null},l:{jsx:(type,props)=>({type,props})},nw:{c:'Loading'},ah:{o:'Verification'},ay:{m:'LoginRecovery'},as:'App'}
      return vm.runInNewContext('('+renderSource+')',inputs)()
    }
    const scope={get:key=>raw.T(key),set:(key,value)=>raw.j(key,value)}
    const login=async()=>{
      const tV=vm.runInNewContext('('+gatewaySource+')',{tS:null})
      const globals={tc:'synthetic-key',tp:false,e2:{},eQ:{status:'ready',api:true},AbortController,tf:noEffect,tV,
        g:{l:()=>({loginWithApiKey:async key=>{assert.equal(key,'synthetic-key');loginRequests.push('apiKey')}})},e$:scope,K:{f:'local'},
        E:{y:noEffect},a:{CodexLoginSuccess:'success',CodexLoginFailure:'failure'},eG:false,eF:noEffect,tN:noEffect,N:descriptors,
        A:{Z:'synthetic-entry'},eW:dest=>navigation.push(dest),eH:path=>path,eV:String,e3:message=>{throw Error(message)},s:{d1:String}}
      await vm.runInNewContext('('+loginSource+')',globals)()
    }
    const complete=(seconds=1794134871)=>vm.runInNewContext('('+completeSource+')',{p:'auto',n:scope,S:descriptors,i:{accountId:null},
      b:{roles:['engineering']},Date:{now:()=>seconds*1000},L:{x:'synthetic-location'},e:undefined,t:'/',c:dest=>navigation.push(dest),x:null,a:null})()
    return {hydrate,evaluate,render,login,complete,navigation,loginRequests,publishes,flushPublishes,messages,persisted,scope,globalState,window:win,
      record:{source:storeSource,exports:raw},setPrincipal:value=>{principal=value},setPendingAccountChange:value=>{pendingAccountChange=value},
      selectOwner:value=>globalState.confirmRendererContentOwner(value)}
  }
  return {create,completionKey,timeKey,atomsKey,ownerKey,globalKeys,sharedKeys:Object.values(tH),ownerContract:{O:owner.v,s6:owner.s},
    nativeApplicationState,services,rpcFacade,preservesSharedApiAtoms:true,split:true}
}

module.exports = {splitOnboardingFixture}
