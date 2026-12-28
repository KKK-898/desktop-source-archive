// Read-only extraction of the reviewed native settings adapter. Native functions
// run against an isolated in-memory settings service; the app is never started.
const assert = require('node:assert/strict');
const asar = require('@electron/asar');
const ts = require('typescript');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

// Installed-package validation accepts the same app.asar path as the other
// native checks. On 26.1215 the renderer lives in its sibling archive.
function localeArchive(packagePath) {
  if (asar.listPackage(packagePath).some(file => /webview[\\/]index\.html$/.test(file))) return packagePath;
  const metadata = JSON.parse(asar.extractFile(packagePath, 'package.json'));
  assert.equal(metadata.name, 'openai-codex-electron');
  return path.join(path.dirname(packagePath), 'webview.asar');
}

let cachedSplit;
function splitLocaleBundle(archive) {
  if (cachedSplit?.archive === archive) return cachedSplit;
  const paths = asar.listPackage(archive).map(file => file.replace(/^[\\/]/, ''));
  const find = regex => {
    const files = paths.filter(file => regex.test(file));
    assert.equal(files.length, 1, 'Expected one native asset matching ' + regex);
    return files[0];
  };
  const text = file => asar.extractFile(archive, file).toString('utf8');
  const html = text(find(/webview[\\/]index\.html$/));
  const entries = [...html.matchAll(/<script type="module" src="([^"]+)"/g)].map(m => m[1]);
  const registry = entries.filter(name => text(path.join('webview', name)).includes('as __webpack_require__'));
  assert.deepEqual(registry, [entries.at(-1)]);
  assert.match(registry[0], /^\/assets\/348410\.[a-f0-9]{10}\.js$/);
  assert.ok(entries.length > 12 && entries.length <= 32);

  // Parse just the needed exports and functions. Never run a chunk initializer,
  // native service, settings factory, or the desktop application's entry point.
  const current = paths.some(name => /[\\/]509236\.[a-f0-9]{10}\.js$/.test(name));
  const [reader, schema, definition] = current ? ['U8qn', 'zi5V', 't2e5'] : ['RxZZ', 'wS3P', 'T2XU'];
  const ids = current ? ['Mh4B','tB0X','oXqZ','WSBH','fOng','Q5ya','P9vf','ke83','H2dV','w8aE','vgO3']
    : ['Mh4B','tB0X','HHvo','hZax','GrLh','Q5ya','P9vf','ke83','H2dV','w8aE','f7Kp'];
  const wanted = new Set([...ids, reader, schema, definition, 'qHgF']);
  const sources = {}, methods = {};
  for (const chunk of current ? [375946, 509236, 953835, 182679, 446058] : [25888, 311944, 245081, 250993, 749749]) {
    const file = find(new RegExp('[\\\\/]' + chunk + '\\.[a-f0-9]{10}\\.js$'));
    const tree = ts.createSourceFile(file, text(file), ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
    const table = tree.statements.filter(ts.isVariableStatement).flatMap(node => [...node.declarationList.declarations])
      .find(decl => decl.name.getText(tree) === '__webpack_modules__')?.initializer;
    assert.ok(table && ts.isObjectLiteralExpression(table));
    for (const member of table.properties) {
      const id = member.name?.getText(tree);
      if (!wanted.has(id)) continue;
      let node = ts.isMethodDeclaration(member) ? member : member.initializer;
      while (ts.isParenthesizedExpression(node)) node = node.expression;
      assert.ok(ts.isMethodDeclaration(node) || ts.isFunctionExpression(node));
      assert.ok(!Object.hasOwn(sources, id));
      sources[id] = node.getText(tree);
      if (id === reader) for (const fn of node.body.statements.filter(ts.isFunctionDeclaration)) {
        if (['L', 'P'].includes(fn.name?.text)) methods[fn.name.text] = fn.getText(tree);
      }
    }
  }
  for (const id of wanted) assert.ok(sources[id], 'Missing native module ' + id);
  assert.match(sources[reader], /L:\(\)=>L,.*\$:\(\)=>P\}/);
  assert.match(sources[schema], current ? /CG:\(\)=>rJ\.z,/ : /CG:\(\)=>rq\.z,/);
  assert.match(sources[schema], current ? /rJ=n\("t2e5"\)/ : /rq=n\("T2XU"\)/);
  assert.match(sources[definition], /z:\(\)=>N,/);
  assert.match(sources[definition], /let N=\{.*localeOverride:u\.I\(\{[^{}]*default:null,[^{}]*key:"localeOverride"/);
  assert.match(sources.qHgF, /"[^"]*\/zh-CN\.json":function\(\)\{return i\.e\(547807\)/);
  const digest = crypto.createHash('sha256').update([...ids.map(id => sources[id]), methods.L, methods.P].join('\n')).digest('hex');
  assert.equal(digest, current ? '66df0266bd255a95a50d62080107dbf36576daf256f301141c9668fc499400f7'
    : 'b6bbf2476d7a3ff3bff29f3339028777a4847b29ee35f61873cd023ac8ef8337',
    'Review changed split locale functions before running this fixture');
  const factories = ids.map(id => ['Mh4B','tB0X'].includes(id) ? sources[id] : id + ':(' + sources[id] + ')');
  const settingsExports = settings => {
    const funcs = Function('a', 's', '"use strict";' + methods.L + methods.P + ';return {L,$:P};')(
      {appServices:{settings}}, {P:promise=>promise});
    return {[reader]:funcs, [schema]:{CG:{localeOverride:{key:'localeOverride',default:null}}}};
  };
  // Read the same two gzip catalogs as the application, entirely in memory.
  const chunk = text(find(/[\\/]547807\.[a-f0-9]{10}\.js$/));
  const catalogs = [...chunk.matchAll(/"assets\/locales\/((?:zh-CN\.)?keys\.[a-f0-9.]+\.json\.codex-gzip)"/g)];
  assert.equal(catalogs.length, 2);
  const [keys, values] = catalogs.map(([,name]) => JSON.parse(zlib.gunzipSync(
    asar.extractFile(archive, path.join('webview','assets','locales',name)))));
  assert.equal(keys.length, values.length);
  const messages = Object.fromEntries(keys.map((key,index) => [key, values[index]]));
  assert.equal(messages['codex.command.settings'], '设置');
  cachedSplit = { archive, entries, entry:registry[0], factories:'({' + factories.join(',') + '})',
    settingsExports, messages, current, reader, schema };
  return cachedSplit;
}

function splitLocaleFixture(archive) {
  const bundle = splitLocaleBundle(archive);
  const calls = [];
  let value = null, executedFactories = 0;
  const services = bundle.settingsExports({
    async read(key) { assert.equal(key, 'localeOverride'); calls.push(['read',key]); return {effective:value}; },
    async write(key,next) { assert.equal(key, 'localeOverride'); calls.push(['write',key,next]); value = next; },
  });
  function requireNative() { executedFactories++; throw Error('No factory may execute'); }
  requireNative.c = Object.fromEntries(Object.entries(services).map(([id, exports]) => [id, {exports}]));
  requireNative.m = { [bundle.reader]: requireNative, [bundle.schema]: requireNative };
  return { module:{__webpack_require__:requireNative}, calls, value:()=>value, executedFactories:()=>executedFactories,
    anchors:{entry:bundle.entry, entries:bundle.entries, reader:bundle.reader, schema:bundle.schema} };
}

function nativeLocaleFixture(packagePath) {
  packagePath = localeArchive(packagePath);
  if (path.basename(packagePath) === 'webview.asar') return splitLocaleFixture(packagePath);
  const wanted=new Set(['RxZZ','kHsu','DBCl','PNIT','GaA7','gXrz']);
  const candidates=new Map(),found=new Map();
  for(const name of asar.listPackage(packagePath).map(p=>p.replace(/^[\\/]/,''))){
    if(!/webview[\\/]assets[\\/].*\.js$/.test(name))continue;
    const text=asar.extractFile(packagePath,name).toString('utf8');
    for(const id of wanted)if(text.includes(id+'(')&&(!candidates.has(id)||text.length<candidates.get(id).text.length))candidates.set(id,{name,text});
  }
  for(const {name,text} of new Map([...candidates.values()].map(item=>[item.name,item])).values()){
    const tree=ts.createSourceFile(name,text,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
    function visit(node){
      if(ts.isMethodDeclaration(node)&&wanted.has(node.name.getText(tree))){found.set(node.name.getText(tree),{node,tree,text:node.getText(tree),name});return;}
      ts.forEachChild(node,visit);
    }
    visit(tree);
  }
  for(const id of wanted)assert.ok(found.has(id),'Missing native locale module '+id);
  const native=found.get('RxZZ');
  const functions={};
  for(const node of native.node.body.statements)if(ts.isFunctionDeclaration(node)&&['b','L'].includes(node.name?.text))functions[node.name.text]=node.getText(native.tree);
  assert.match(native.text,/LA:(?:\(\)=>)?b/);assert.match(native.text,/cz:(?:\(\)=>)?L/);
  assert.match(functions.b,/appServices\.settings\.read\(e\.key\)/);assert.match(functions.b,/\.effective/);
  assert.match(functions.L,/appServices\.settings\.write\(e\.key,t\)/);
  assert.match(found.get('DBCl').text,/Szl:\(\)=>e3\.Sz/);
  assert.match(found.get('DBCl').text,/e3=\w+\("PNIT"\)/);
  assert.match(found.get('PNIT').text,/Sz:\(\)=>l\.Sz/);
  assert.match(found.get('PNIT').text,/l=\w+\("kHsu"\)/);
  assert.match(found.get('GaA7').text,/appServices:\(\)=>o/);
  let descriptor;
  assert.match(found.get('kHsu').text,/Sz:\(\)=>h\.S/);
  assert.match(found.get('kHsu').text,/h=\w+\("gXrz"\)/);
  const schema=found.get('gXrz');
  function setting(node){
    if(ts.isPropertyAssignment(node)&&node.name.getText(schema.tree)==='localeOverride'){
      const definition=node.initializer.arguments?.[0];assert.ok(definition&&ts.isObjectLiteralExpression(definition));
      const key=definition.properties.find(p=>p.name?.getText(schema.tree)==='key')?.initializer;
      const fallback=definition.properties.find(p=>p.name?.getText(schema.tree)==='default')?.initializer;
      assert.ok(key&&ts.isStringLiteral(key));assert.equal(key.text,'localeOverride');assert.equal(fallback?.kind,ts.SyntaxKind.NullKeyword);
      descriptor={key:key.text,default:null};
    }
    ts.forEachChild(node,setting);
  }
  setting(schema.node);assert.ok(descriptor);
  const html=asar.extractFile(packagePath,'webview\\index.html').toString();
  const entries=[...html.matchAll(/<script type="module" src="([^"]+)"/g)].map(m=>m[1]);
  const entry=entries.find(name=>asar.extractFile(packagePath,'webview\\'+name.replace(/^\//,'').replaceAll('/','\\')).toString().includes('as __webpack_require__'));
  assert.ok(entry);
  let value=null, executedFactories=0;const calls=[];
  const services={appServices:{settings:{async read(key){assert.equal(key,'localeOverride');calls.push(['read',key]);return {effective:value};},async write(key,next){assert.equal(key,'localeOverride');calls.push(['write',key,next]);value=next;}}}};
  const nativeFunctions=Function('a','s',`"use strict";${functions.b};${functions.L};return {LA:b,cz:L};`)(services,{P:async promise=>await promise});
  const moduleExports={};Object.defineProperty(moduleExports,'Szl',{enumerable:true,get:()=>({localeOverride:descriptor})});
  function requireNative(){executedFactories++;throw Error('No native module factory may execute');}
  requireNative.c={RxZZ:{exports:nativeFunctions},DBCl:{exports:moduleExports}};
  requireNative.m=Object.fromEntries([...found].map(([id])=>[id,()=>{executedFactories++;throw Error('No factory');}]));
  return {module:{__webpack_require__:requireNative},calls,setValue:next=>{value=next;},value:()=>value,
    executedFactories:()=>executedFactories,anchors:{entry,modules:[...found.keys()],descriptor,readSource:functions.b,writeSource:functions.L}};
}
module.exports={nativeLocaleFixture,localeArchive,splitLocaleBundle};
