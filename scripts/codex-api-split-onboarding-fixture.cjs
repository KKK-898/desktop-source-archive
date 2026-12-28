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

// Minified bindings differ between releases. Only rename synthetic inputs,
// leaving every native leaf byte-for-byte identical to its reviewed hash.
function remap(inputs, aliases) {
  const entries = Object.entries(inputs).map(([key,value]) => [aliases[key] || key,value])
  const mapped = Object.fromEntries(entries)
  assert.equal(Object.keys(mapped).length, entries.length, 'conflicting native dependency aliases')
  return mapped
}

function splitOnboardingFixture(packagePath) {
  const version = JSON.parse(asar.extractFile(packagePath, 'package.json')).version
  const december18 = version === '26.1218.51550'
  assert.ok(version === splitVersion || december18, 'Unreviewed split onboarding package: ' + version)
  const ids = december18 ? {
    host:'early-bootstrap-601-de498517eab2da3a', owner:'early-bootstrap-53-129f35c7a3a10b4d',
    keys:'26814', globals:'30247', tab:'t6', route:'l5', section:'eE', storage:'9273', ownership:'97507',
    state:'38151', guard:'e$', custom:'85763', archives:'97036', unread:'28546', rpc:'98597',
    atomService:'evG', principal:'C_', isTab:'evK', application:'eCG', delegate:'ely',
    catalog:'enc', membership:'eqI', assignments:'eqA', store:'tslf', renderer:'wkLk', redirect:'bOaq',
    login:'758528.e69c7e5af8', completion:'945340.6e6cb36d05', atoms:'509236.0fcf2baf94', descriptors:'qP9X',
  } : {
    host:'early-bootstrap-134-f75aaaef5b525f28', owner:'early-bootstrap-928-29a56f6095bb2ab4',
    keys:'22001', globals:'8636', tab:'tU', route:'sh', section:'eS', storage:'78200', ownership:'21930',
    state:'79180', guard:'eB', custom:'99790', archives:'62417', unread:'41283', rpc:'57411',
    atomService:'eEg', principal:'Ay', isTab:'eEw', application:'eDt', delegate:'egl',
    catalog:'edc', membership:'eJp', assignments:'eJm', store:'kpIY', renderer:'DdoP', redirect:'eX9b',
    login:'867815.fd41fdb7ba', completion:'159817.ff1aa96a90', atoms:'736851.b5fcb48660', descriptors:'bdDz',
  }
  const hashes = december18 ? {
    storage:'d8ac96df2e8fefc021a2e914e13419ed3694de98eb99f921d7f343c7dcec97e3',
    ownership:'bdb65c6a65626ea2596239a7d1c0e9b5c1f8b87710eea46bc386487dd55f9a8b',
    ownerClass:'9587e9a6fa077cc9594e9e5796a51b5208ecec670236175f31c677d193c1254c',
    rpc:'dd633f9dbc39904c8cab306c09be1653bea4ad4aca75dea047946f82fc5ced84',
    atomService:'c082d13f62174551a7b2c69a55b3f06e839884e299ed5a12a8a4488fb437bdfa',
    principal:'ed62ec96192751c4f890466a5bae221b0117fb79bd6f87d6118b08841a010391',
    application:'3c3c6e79750bce7393d2f6450d3eb8bbb075935bf24cd7e381235273a6742951',
    delegate:'abc1bd8206ddd02230834fcfef712f57738aeb0fba7a9753318ccf2725a5329e',
    catalog:'4ba4311e45197fd2a89e66d54b7dae9603d114ce1f38e2201fff7084fa19a956',
    membership:'944fdb307c66e4d0e5e982ddcf64e3a3ea5cbf0e6d64a4f8d5c103a82f23eb23',
    assignments:'190b4e8285fc930dbdbefc4504a930a37383a32070f9c2bf82876b05a8101742',
    store:'bb8b993656885479847aa0e9486ef3efd244dfd8e0ab840b3ce1eb15b0059e46',
    renderer:'10bc22cd54afcc267ac96fcc0f8954965532aa393d16d5727e7966aea7ab995f',
    redirect:'ddf3c90fdb9aad4524f88068148c869536d1521ac2bdb3ccff5384df5d703051',
    login:'5a4d2fa70476ac049dbd13c73bb4986223703066fa9ccc28fac7e99ab9ee3fd4',
    gateway:'eaffe3687792a4d434913c63bf55ad9095f41cbf342a34b2b2edadd77398bc78',
    completion:'d1a91ca8c41415dfc1c438d7f1f6d906d71b620cf12760afc0ec25cd4f02c4f5',
    descriptors:'0f97dc1c5981c9db3fc832d3833946b13fc75f5dbddc5cc44b8ea9a4a820954a',
  } : {
    storage:'a9bbcd535ddea6af78aa7ca35f84bdd89ab348de162c0bae3df9df6c86f4e6de',
    ownership:'064079556a9f32011137c95028f3995775b31f871fe6f05ea5b4aae6775a812b',
    ownerClass:'21d3f512ff9a77ee8addd2293958f08fcc23153819b50708e3bfcacfcde57f3a',
    rpc:'3324cdf3cd43611aa222e7ce80c1d7f7538ef1214cade083cf9827b3409701b0',
    atomService:'9424f62f7923f809f76cbfda7d0879aae8e95c524db0fe3893f7d4d03ee17c28',
    principal:'650a2122ea0ce11d46d8730aa7302e9633690bc7b2f7fa8387875508af83fce0',
    application:'6f99bd07eb99e9d004c06050b58ed3421df81c9007f4bc09acb7a3c840581e13',
    delegate:'6e2c4fbb91ab9774bccaa1279f5d21e0e1d7ada67fe69ffedb4f9c830194db91',
    catalog:'50fa12fd3ee2d6d83917b0fe189155e83c74639de482878d19a7300936b9a8b4',
    membership:'b6222bbc24edd9b623480a42e513ad88ea07f19677cc9ba1f2c69442697e4b98',
    assignments:'3a5ba432bc6feeaf9722bdf5e6c02bdbc4299ff3e21da20dfeb63f902a1e04b7',
    store:'f212eb8cd39fa0b7b665543883ca0d16ac8aa0b08e207554207a1d3b04c2a677',
    renderer:'45be202cfa6ac422443dde9ef54b40b744a74c4e0926f62e708fa1d14442d49b',
    redirect:'9fbe867a82f9ea5708c9d6691c8c87d1973ea79fa8f9405186016af08ac5a9b9',
    login:'7decec7ee1ea714d502471a52db964b3a7367a2eeb095350aa8c7d84ab043712',
    gateway:'d24dfbd2a4a5799f9a822e1d13014c12c6989ebab51c7b0b23d3084d25774880',
    completion:'2321235bc123abfb726987cde6178c0817668595f07e1c0ed833caeb87f68cb1',
    descriptors:'f7522e9fa4cc1d41befd367d51efd6be8b233c8c17c7fecaa7d55168867e1eff',
  }
  const parse = (archive, file) => ts.createSourceFile(file, asar.extractFile(archive, file).toString(), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const main = file => parse(packagePath, path.join('.vite', 'build', file + '.js'))
  const web = file => parse(splitPath(packagePath), path.join('webview', 'assets', 'async', file + '.js'))
  const root = main('early-bootstrap')
  const host = main(ids.host)
  const ownerTree = main(ids.owner)
  const factory = (tree, id) => find(tree, n => ts.isMethodDeclaration(n) && n.name.text === id, 'native main factory ' + id)
  const literal = (tree, name) => find(tree, n => ts.isVariableDeclaration(n) && n.name.text === name && n.initializer && ts.isStringLiteral(n.initializer), 'native key ' + name).initializer.text
  const keys = factory(root, ids.keys)
  const enumValues = (tree, member) => {
    const object = find(tree, n => ts.isObjectLiteralExpression(n) && n.properties.some(p => p.name?.text === member), 'native enum ' + member)
    return Object.fromEntries(object.properties.map(p => {
      assert.ok(ts.isPropertyAssignment(p) && ts.isStringLiteral(p.initializer), 'literal owner key')
      return [p.name.text, p.initializer.text]
    }))
  }
  assert.match(keys.getText(), december18 ? /h6:\(\)=>av\.x/ : /h6:\(\)=>n4\.Q/)
  assert.match(keys.getText(), december18 ? /av=n\(30247\)/ : /n4=n\(8636\)/)
  const globalFactory = factory(root, ids.globals)
  if (december18) {
    pinned(keys, 'a19f467a172f7238b8f0cdcb8885d904dc4b2d7e7ff2e425a664a17aea16d2c8')
    pinned(globalFactory, '07db19c65e01807bf05bb0a21c3fbfd3dde4c579fd268db75a5cffcaa7b8f67f')
  }
  const globalKeys = enumValues(globalFactory, 'OPEN_IN_TARGET_PREFERENCES')
  const tH = enumValues(keys, 'LAST_COMPLETED_ONBOARDING')
  const keyFn = find(keys, n => ts.isFunctionDeclaration(n) && n.name?.text === ids.section && n.getText().includes('account-section-import-owner:'), 'section owner key')
  const tF = {h6: globalKeys, tH, JB: literal(keys, ids.tab), Rv: literal(keys, ids.route), KT: literal(keys, 'c'),
    iT: vm.runInNewContext('(' + keyFn.getText() + ')'), R4: () => null}
  const x = bundle(pinned(factory(ownerTree, ids.storage), hashes.storage), ids.storage)
  const ownerModule = pinned(factory(ownerTree, ids.ownership), hashes.ownership)
  const owner = bundle(ownerModule, ids.ownership, {78335: require('node:crypto'), [ids.keys]: tF, [ids.storage]: x})
  const ownerClass = find(ownerTree, n => ts.isClassDeclaration(n) && n.members.some(m => m.name?.text === 'confirmContentOwner'), 'global state owner')
  pinned(ownerClass, hashes.ownerClass)
  const methods = (node, names) => '({' + names.map(name => {
    const found = node.members.filter(m => m.name?.text === name)
    assert.equal(found.length, 1, 'native ' + name)
    return found[0].getText()
  }).join(',') + '})'
  const ownerSource = methods(ownerClass, ['prepareForRenderer','needsRendererContentOwner','confirmRendererContentOwner',
    'confirmContentOwner','getOwnerAtom','storageKey','get','getStored','getPersistedAtom','setPersistedAtom',
    'set','writeValue','update','persistForKey','tracksDatabaseChanges'])
  const ownerFactory = factory(ownerTree, ids.state)
  if (december18) pinned(ownerFactory, '77e7528993bff1d5e683a019c5612592368c9e807ea280b62c9dec44fe2950d6')
  const guard = find(ownerFactory, n => ts.isFunctionDeclaration(n) && n.name?.text === ids.guard, 'native object guard')
  const constants = (id, key) => find(factory(ownerTree, id), n => ts.isPropertyAssignment(n) && n.name.text === key && ts.isStringLiteral(n.initializer), 'native host key ' + key).initializer.text
  const statsig = december18 ? 'ef' : 'ep', catalogReady = december18 ? 'ew' : 'eA'
  const ownerMethods = evaluate(ownerSource, {x, p:tF, R:owner, m:{U:constants(ids.custom,'U')}, j:{o:constants(ids.archives,'o')},
    [statsig]:literal(ownerFactory, statsig), [catalogReady]:literal(ownerFactory, catalogReady),
    [ids.guard]:vm.runInThisContext('(' + guard.getText() + ')')})
  const rpc = bundle(pinned(factory(root, ids.rpc), hashes.rpc), ids.rpc)
  const rpcFacade = handlers => {
    class TestTarget extends rpc.T {}
    Object.assign(TestTarget.prototype, handlers)
    return new rpc.A(new TestTarget())
  }
  const hostClass = key => {
    const name = ids[key]
    const node = find(host, n => ts.isClassDeclaration(n) && n.name?.text === name, 'native ' + name)
    pinned(node, hashes[key])
    return node
  }
  const atomService = hostClass('atomService')
  const principalSource = pinned(find(host, n => ts.isFunctionDeclaration(n) && n.name?.text === ids.principal && n.getText().includes('getBackendAuthSignal'), 'host principal resolver'), hashes.principal)
  const hostKeys = december18 ? 'tE' : 'tF', hostRpc = december18 ? 'i3' : 'i0'
  const isTab = find(host, n => ts.isFunctionDeclaration(n) && n.name?.text === ids.isTab && n.getText().includes('startsWith(' + hostKeys + '.JB)'), 'native tab prefix check')
  if (december18) pinned(isTab, 'fa52dd865577682421305f684d0545959483df97eb68b647b78c77dc9d527731')
  const native = evaluate(methods(atomService, ['read','update','activeSshArchives']), {
    [december18?'hm':'Av']:owner, [hostKeys]:tF, [december18?'evV':'eEf']:{y:constants(ids.unread,'y')},
    [ids.principal]:evaluate(principalSource, {}), [ids.isTab]:evaluate(isTab.getText(), {[hostKeys]:tF})})
  const allowedKeys = december18 ? 'elw' : 'ego'
  assert.ok(host.text.includes(allowedKeys + '=new Set(Object.values(' + hostKeys + '.h6))'))
  const ApplicationState = evaluate(hostClass('application').getText(), {[hostRpc]:rpc, [hostKeys]:tF})
  const StateDelegate = evaluate(hostClass('delegate').getText(), {[hostKeys]:tF,[allowedKeys]:new Set(Object.values(globalKeys))})
  function nativeApplicationState(read, write) {
    const delegate = new StateDelegate({}, {get:read,set:write}, {})
    return new rpc.A(new ApplicationState(delegate))
  }
  const services = (catalog, assignments) => {
    const globals = {[hostRpc]:rpc,[hostKeys]:{...tF, CK:catalog, WM:assignments}}
    const ProjectCatalog = evaluate(hostClass('catalog').getText(), globals)
    const Membership = evaluate(hostClass('membership').getText(), globals)
    const ThreadProjectAssignments = evaluate(hostClass('assignments').getText(), {...globals,[ids.membership]:Membership})
    return (state, read, write) => {
      const targets = {applicationState:new ApplicationState(new StateDelegate({}, {get:read,set:write}, {})),
        projectCatalog:new ProjectCatalog(read),threadProjectAssignments:new ThreadProjectAssignments(state,{})}
      return {targets,services:Object.fromEntries(Object.entries(targets).map(([name,target])=>[name,new rpc.A(target)]))}
    }
  }
  const preload = main('preload')
  const userAgent = find(preload, n => ts.isPropertyAssignment(n) && n.name.text === 'desktopUserAgent', 'native desktop version')
  if (december18) pinned(userAgent.initializer, '2d6a7224162b843734ecae2a6e47ca77b1e1e0409c57082ef2d64253fce5ff0c')
  const desktopUserAgent = vm.runInNewContext('(' + userAgent.initializer.getText() + ')', {[december18?'eg':'ew']:{appVersion:version},process:{platform:'win32',arch:'x64'},ec:{win32:'Windows NT 10.0'}})
  assert.ok(desktopUserAgent.startsWith('Codex Desktop/' + version + ' ('))
  const storeSource = reviewed(packagePath, 'common', ids.store, hashes.store).source
  const route = chunk(packagePath, 'ui').get(ids.renderer).node
  const renderSource = pinned(find(route, n => ts.isFunctionExpression(n) && !n.parameters.length && n.getText().includes('backendOnboardingCompleted:'), 'native onboarding renderer'), hashes.renderer)
  const gateNode = find(route, n => ts.isFunctionExpression(n) && n.parameters.length === 1 && ts.isObjectBindingPattern(n.parameters[0].name)
    && n.parameters[0].name.getText().includes('projectlessOnboardingCompleted:'), 'native route decision')
  if (december18) pinned(gateNode, '4c3b25b3add5509fa123f3bb5d72563c481e89ef097adba31e853e0ab47d906b')
  const gate = vm.runInNewContext('(' + gateNode.getText() + ')')
  const redirect = bundle(reviewed(packagePath, 'ui', ids.redirect, hashes.redirect).source,
    ids.redirect,{[december18?'zi5V':'wS3P']:{qh:'/synthetic-exempt'},[december18?'DYof':'v9XN']:{l:dest=>dest}},{URLSearchParams})
  const loginTree = web(ids.login)
  const callback = (tree, marker, expected) => pinned(find(tree, n => ts.isArrowFunction(n) && ts.isBlock(n.body) && n.getText().length<2600 && n.getText().includes(marker), 'native callback ' + marker), expected)
  const loginSource = callback(loginTree, december18 ? 'let e=tc.trim();if(!e||tf' : 'let e=tc.trim();if(!e||tp', hashes.login)
  const gatewaySource = callback(loginTree, december18 ? 'if(null==tk)return!0;eV.set(x.e,"connecting")' : 'if(null==tS)return!0;e$.set(x.e,"connecting")', hashes.gateway)
  const completeSource = callback(web(ids.completion), 'n.set(S.I,!0)', hashes.completion)
  const atomDefs = reviewed(packagePath, ids.atoms, ids.descriptors, hashes.descriptors)
  const {O:atomsKey,W:ownerKey} = owner, completionKey=tH.PROJECTLESS_ONBOARDING_COMPLETED, timeKey=tH.LAST_COMPLETED_ONBOARDING
  const noEffect = () => {}
  const descriptorInputs = {fo2r:{u:noEffect},OWtl:{u:'scope'},ndjw:{},Nwp9:{m:key=>key},jNDj:{F:completionKey,q:timeKey},Zbs9:{},Q24J:{}}
  const descriptors = bundle(atomDefs.source,ids.descriptors,december18 ? remap(descriptorInputs,{
    fo2r:'KQsa',OWtl:'K9HU',ndjw:'wEbs',Nwp9:'loGw',jNDj:'ZLrE',Zbs9:'yTen',Q24J:'eh4V'
  }) : descriptorInputs)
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
    const storeInputs = {SZCv:Object.is,xIER:{x:()=>({batch:fn=>fn()})},IqdP:{u:()=>({emit:noEffect})},M0rR:{u:()=>false},
      waIq:{m:()=>assert.fail('record update')},owEK:{U:'sidebar-custom-sections-v3'}}
    if (december18) {
      storeInputs.IHOb = {Q:'browser-global-privacy-control'}
      storeInputs.M0rR = {u:value=>value !== null && typeof value === 'object' && !Array.isArray(value)}
    }
    const raw = bundle(storeSource,ids.store,december18 ? remap(storeInputs,{
      SZCv:'y10P',xIER:'TNeg',IqdP:'cS6K',M0rR:'dBRv',waIq:'X45Y',owEK:'IfYY'
    }) : storeInputs,{window:win, setTimeout,clearTimeout})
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
      return vm.runInNewContext('('+renderSource+')',december18 ? remap(inputs,{
        p:'h',h:'p',R:'O',N:'M',ac:'ag',nm:'nw',ap:'ab',av:'aS',ag:'aw',ng:'nS',
        to:'tu',nj:'nM',nI:'nP',ab:'aC',ax:'aj',aI:'aA',na:'nu',a_:'aP',nS:'nk',
        au:'ay',ad:'av',nw:'nT',ah:'ax',ay:'aE',as:'ap'
      }) : inputs)()
    }
    const scope={get:key=>raw.T(key),set:(key,value)=>raw.j(key,value)}
    const login=async()=>{
      const tV=vm.runInNewContext('('+gatewaySource+')',{[december18?'tk':'tS']:null})
      const globals={tc:'synthetic-key',tp:false,e2:{},eQ:{status:'ready',api:true},AbortController,tf:noEffect,tV,
        g:{l:()=>({loginWithApiKey:async key=>{assert.equal(key,'synthetic-key');loginRequests.push('apiKey')}})},e$:scope,K:{f:'local'},
        E:{y:noEffect},a:{CodexLoginSuccess:'success',CodexLoginFailure:'failure'},eG:false,eF:noEffect,tN:noEffect,N:descriptors,
        A:{Z:'synthetic-entry'},eW:dest=>navigation.push(dest),eH:path=>path,eV:String,e3:message=>{throw Error(message)},s:{d1:String}}
      await vm.runInNewContext('('+loginSource+')',december18 ? remap(globals,{
        tp:'tf',eQ:'eX',tf:'tg',e$:'eV',K:'P',a:'r',eG:'eB',eW:'e$',eH:'eW',eV:'eU'
      }) : globals)()
    }
    const complete=(seconds=1794134871)=>vm.runInNewContext('('+completeSource+')',{p:'auto',n:scope,S:descriptors,i:{accountId:null},
      b:{roles:['engineering']},Date:{now:()=>seconds*1000},[december18?'X':'L']:{x:'synthetic-location'},e:undefined,t:'/',c:dest=>navigation.push(dest),x:null,a:null,...(december18?{s:null}:{})})()
    return {hydrate,evaluate,render,login,complete,navigation,loginRequests,publishes,flushPublishes,messages,persisted,scope,globalState,window:win,
      record:{source:storeSource,exports:raw},setPrincipal:value=>{principal=value},setPendingAccountChange:value=>{pendingAccountChange=value},
      selectOwner:value=>globalState.confirmRendererContentOwner(value)}
  }
  return {create,completionKey,timeKey,atomsKey,ownerKey,globalKeys,sharedKeys:Object.values(tH),ownerContract:{O:owner.v,s6:owner.s},
    nativeApplicationState,services,rpcFacade,preservesSharedApiAtoms:true,split:true}
}

module.exports = {splitOnboardingFixture}
