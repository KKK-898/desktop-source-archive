// Local API service tiers for the split renderer. Leave every native account
// decision in place. Consult our own route only on an empty native result.
// No writes, inferred identities, remote requests or default-to-Fast behavior.
function createCodexManagedFast(root, getState) {
  const service = 'window.__gaogeCodexNativeFastRuntime?.managed';
  const local = (state, host) => state && state === getState() && host === 'local'
    && state.enabled === true && state.localApiConfigured === true && state.provider === 'custom'
    && typeof state.scopeKey === 'string' && /^[0-9a-f]{64}$/.test(state.scopeKey)
    && Array.isArray(state.models) && state.models.length > 0;
  const api = auth => auth === 'apiKey' || auth === 'apikey';
  const fastOnly = Object.freeze({ fast: true, ultrafast: false });
  const record = value => !!value && typeof value === 'object' && !Array.isArray(value);
  function validRequirements(data) {
    if (!record(data) || !Object.hasOwn(data, 'requirements')) return false;
    const policy = data.requirements;
    // null is the app server's explicit "no managed requirements" response.
    if (policy === null) return true;
    if (!record(policy) || (Object.hasOwn(policy, 'allowLocal') && policy.allowLocal !== true)) return false;
    const features = policy.featureRequirements;
    return features === undefined || features === null || (record(features)
      && (!Object.hasOwn(features, 'fast_mode') || features.fast_mode === true));
  }
  function access(host, auth, data, project) {
    if (!local(getState(), host) || !api(auth) || !validRequirements(data) || typeof project !== 'function') return null;
    // The desktop's policy projection is authoritative, including denials.
    try { return project(data)?.fast === true ? fastOnly : null; } catch (_) { return null; }
  }
  async function request(scope, host, auth, query, project, readAuth) {
    const state = getState();
    if (!local(state, host) || !api(auth)) return null;
    try {
      const data = await query.G(scope, host, { priority: 'critical' });
      if (!local(state, host) || await readAuth(scope, host) !== auth || !local(state, host)) return null;
      const result = access(host, auth, data, project);
      if (result) scope.query.setData(query.b, { authMethod: auth, hostId: host }, data);
      return result;
    } catch (_) { return null; }
  }
  async function declaresFast(client, provider, model, current) {
    const seen = new Set();
    let candidate, cursor = null;
    do {
      if (!current() || seen.size >= 32 || seen.has(cursor)) return false;
      seen.add(cursor);
      const page = await client.sendRequest('model/list',
        { modelProvider: provider, includeHidden: false, cursor, limit: 100 }, { priority: 'critical' });
      if (!Array.isArray(page?.data)) return false;
      for (const entry of page.data) {
        if (entry.model !== model && entry.id !== model) continue;
        if (candidate || entry.hidden === true) return false;
        candidate = entry;
      }
      cursor = page.nextCursor;
      if (cursor != null && (typeof cursor !== 'string' || !cursor.length)) return false;
    } while (cursor != null);
    if (!candidate) return false;
    // Prefer the current model/list contract even when it explicitly lists
    // no tiers. Older providers can return the serialized catalog instead.
    for (const field of ['serviceTiers', 'service_tiers', 'additionalSpeedTiers', 'additional_speed_tiers']) {
      if (!Object.hasOwn(candidate, field)) continue;
      const tiers = candidate[field];
      return Array.isArray(tiers) && tiers.some(entry => {
        const id = typeof entry === 'string' ? entry : entry?.id;
        return id === 'priority' || id === 'fast';
      });
    }
    return false;
  }
  async function queued(manager, runtime, thread, host, options, auth) {
    try {
      const state = getState();
      if (!local(state, host) || manager.getHostId() !== host || manager.isCloudHost) return null;
      const critical = { priority: 'critical' };
      const readAuth = async () => (await manager.getAccount(critical))?.account?.type;
      if (!options) auth = await readAuth();
      if (!api(auth) || await runtime.isUsingCopilotInference() !== false) return null;
      const provider = manager.getThreadModelProvider(thread);
      if (provider != null && provider !== state.provider) return null;
      const client = manager.requestClient;
      const current = () => local(state, host) && manager.getHostId() === host && !manager.isCloudHost
        && manager.requestClient === client && manager.getThreadModelProvider(thread) === provider;
      if (!current()) return null;
      const { config } = await client.sendRequest('config/read', { includeLayers: false, cwd: null }, critical);
      if (!current() || config?.model_provider !== state.provider || config.profile != null) return null;
      const tier = options ? options.serviceTier : config.service_tier;
      if (tier !== 'priority' && tier !== 'fast') return null;
      const selected = () => options?.model ?? options?.collaborationMode?.settings?.model
        ?? manager.getConversation(thread)?.latestModel ?? config.model;
      const model = selected();
      if (typeof model !== 'string' || !model || !state.models.includes(model)) return null;
      const policy = await client.sendRequest('configRequirements/read', undefined, critical);
      if (!validRequirements(policy) || !await declaresFast(client, state.provider, model, current)) return null;
      if (!current() || await readAuth() !== auth || await runtime.isUsingCopilotInference() !== false
        || !current() || model !== selected() || (options && options.serviceTier !== tier)) return null;
      return tier;
    } catch (_) { return null; }
  }

  // Rspack now emits both object methods and parenthesized function values.
  // Inspect their unmodified Function#toString representation. Every binding
  // below comes from the same operation as the value it accompanies.
  const id = '[A-Za-z_$][\\w$]*';
  const pattern = fragments => new RegExp(fragments.join('').replaceAll('@', id), 'g');
  const checks = [
    {
      name: 'ui-access',
      pattern: pattern([
        'function (?<type>@)\\((?<a>@)\\)\\{return"chatgpt"===\\k<a>\\|\\|"personalAccessToken"===\\k<a>\\|\\|"amazonBedrock"===\\k<a>\\}',
        '[^]{0,160}?(?<host>@)=@\\?\\.hostId\\?\\?"local",(?<identity>@)=@\\.@\\(\\k<host>\\),(?<auth>@)=\\k<identity>\\?\\.authMethod;',
        '[^;]{0,75}?\\k<type>\\(\\k<auth>\\)[^;]{0,90}?;let (?<ok>@)=@,@=\\k<identity>\\?\\.authMethod\\?\\?null;',
        '[^]{0,165}?let\\{data:(?<data>@),isPending:@,isLoadingError:@,error:@,refetch:@\\}=@\\.@\\(@\\.@,@\\),',
        '(?<loading>@)=!!\\k<identity>\\?\\.isLoading\\|\\|\\k<ok>&&@;[^;]{0,125}?\\k<ok>&&!\\k<loading>&&null!=\\k<data>\\?(?<project>@\\.W)\\(\\k<data>\\):null,',
        '[^;]{0,110}?;(?<site>let (?<value>@)=@);return [^;]{0,220}?serviceTierAccess:\\k<value>,isLoading:\\k<loading>,retry:',
      ]),
      distinct: ['host', 'identity', 'auth', 'data', 'loading', 'value'],
      edit: g => g.site + '??(!' + g.loading + '?' + service + '?.access(' + [g.host, g.auth, g.data, g.project].join(',') + ')??null:null)',
    },
    {
      name: 'request-access',
      pattern: pattern([
        'async function\\((?<scope>@),(?<host>@)\\)\\{let (?<auth>@)=await (?<readAuth>@\\.s)\\(\\k<scope>,\\k<host>\\);',
        'if\\("chatgpt"!==\\k<auth>&&"personalAccessToken"!==\\k<auth>&&"amazonBedrock"!==\\k<auth>\\)(?<site>return null);',
        'let (?<data>@)=await (?<query>@)\\.G\\(\\k<scope>,\\k<host>,\\{priority:"critical"\\}\\);',
        'return \\k<scope>\\.query\\.setData\\(\\k<query>\\.b,\\{authMethod:\\k<auth>,hostId:\\k<host>\\},\\k<data>\\),(?<project>@\\.W)\\(\\k<data>\\)\\}',
      ]),
      distinct: ['scope', 'host', 'auth', 'data', 'query'],
      edit: g => 'return ' + service + '?.request(' + [g.scope, g.host, g.auth, g.query, g.project, g.readAuth].join(',') + ')??null',
    },
    {
      name: 'queue-default-access',
      pattern: pattern([
        'function\\((?<manager>@),\\{runtime:(?<runtime>@)\\},(?<before>@),@\\)\\{let (?<pending>@)=null;',
        'return\\{async readServiceTier\\((?<thread>@)\\)\\{for\\(;null!=\\k<pending>;\\)await \\k<pending>\\.catch\\(\\(\\)=>void 0\\);return \\k<before>\\(\\),',
        // 26.1218 adds an inert compiler directive to the default tier reader.
        // Preserve it in the native call. Other prologues remain unsupported.
        '(?<site>async function\\(@,@,@,@,@\\)\\{(?:"use owl ic1:1234s";)?try\\{if\\(!await @\\(\\)\\)return null;let @=await @\\.sendRequest\\("configRequirements/read",',
        '[^]{0,220}?"config/read"[^]{0,240}?"model/list"[^]{0,580}?\\}\\}\\(\\k<manager>\\.requestClient,\\k<manager>\\.logger,',
        '\\k<manager>\\.getConversation\\(\\k<thread>\\)\\?\\.latestModel\\|\\|null,async\\(\\)=>\\{',
        'if\\("local"===\\k<manager>\\.getHostId\\(\\)&&await \\k<runtime>\\.isUsingCopilotInference\\(\\)\\)return!1;',
        'let (?<result>@)=await \\k<manager>\\.getAccount\\(\\{priority:"critical"\\}\\);',
        'return \\k<result>\\.account\\?\\.type==="chatgpt"\\|\\|\\k<result>\\.account\\?\\.type==="amazonBedrock"\\},',
        '\\k<manager>\\.getThreadModelProvider\\(\\k<thread>\\)\\))\\},async writeServiceTier\\(',
      ]),
      distinct: ['manager', 'runtime', 'thread', 'pending', 'result'],
      edit: g => '(await ' + g.site + ')??' + service + '?.queued(' + [g.manager, g.runtime, g.thread, g.manager + '.getHostId()'].join(',') + ')??null',
    },
    {
      name: 'queue-explicit-access',
      pattern: pattern([
        'prepare:function\\((?<manager>@),\\{settings:(?<settings>@),storage:@,filesystem:@,runtime:(?<runtime>@)\\},(?<read>@),@,@\\)\\{',
        'return async\\((?<thread>@),(?<message>@)\\)=>\\{if\\(@\\.@\\(\\k<message>\\.context\\)\\)return\\{status:"paused",reason:"interactive-preparation-required"\\};',
        'let (?<options>@)=\\k<message>\\.submissionOptions,@=\\k<message>\\.context\\.workPermissions,@=null!=@,',
        '(?<host>@)=\\k<options>\\?\\.executionHostId\\?\\?\\k<manager>\\.getHostId\\(\\);',
        '[^]{0,2400}?let\\[@,@\\]=await Promise\\.all\\(\\[\\(async\\(\\)=>\\{if\\(null==\\k<options>\\)return \\k<read>\\(\\k<thread>\\);',
        'if\\(null==\\k<options>\\.serviceTier\\)return null;let\\{account:(?<account>@)\\}=await \\k<manager>\\.getAccount\\(\\{priority:"critical"\\}\\);',
        'return \\k<account>\\?\\.type==="chatgpt"\\|\\|\\k<account>\\?\\.type==="amazonBedrock"(?<site>\\?\\k<options>\\.serviceTier:null)',
        '\\}\\)\\(\\),\\k<options>\\?\\.usePermissionSelection\\?\\?\\k<settings>\\.readPermissionRefreshEnabled\\(\\)\\]\\)',
      ]),
      distinct: ['manager', 'runtime', 'host', 'thread', 'options', 'account'],
      edit: g => '?' + g.options + '.serviceTier:' + service + '?.queued('
        + [g.manager, g.runtime, g.thread, g.host, g.options, g.account + '?.type'].join(',') + ')??null',
    },
  ];

  const failure = (reason, matches = {}) => ({ ok: false, factories: [], modules: [],
    diagnostics: { reason, matches, rewriters: { fast: reason } } });
  function planFactories(factories) {
    if (!Array.isArray(factories) || !factories.length || factories.length > 64) return failure('invalid-factories');
    const keys = new Set(), edits = new Map(), matches = {};
    let bytes = 0;
    for (const { key, source } of factories) {
      if (typeof key !== 'string' || !new RegExp('^' + id + '$').test(key) || keys.has(key)
        || ['__proto__', 'constructor', 'prototype'].includes(key)
        || typeof source !== 'string' || !(source.startsWith(key + '(') || source.startsWith('function('))
        || !pattern(['^@\\(@,@(?:,@)?\\)\\{']).test(source)) return failure('invalid-factories');
      keys.add(key);
      bytes += source.length;
      if (bytes > 24 * 1024 * 1024) return failure('factories-too-large');
    }
    for (const check of checks) {
      const found = factories.flatMap(factory => [...factory.source.matchAll(check.pattern)].map(match => ({ factory, match })));
      matches[check.name] = found.length;
      if (found.length !== 1) continue;
      const { factory, match } = found[0];
      const g = match.groups;
      const bindings = check.distinct.map(name => g[name]);
      if (new Set(bindings).size !== bindings.length) return failure('shadowed-bindings', matches);
      const offset = match[0].indexOf(g.site);
      if (offset < 0 || offset !== match[0].lastIndexOf(g.site)) return failure('unsupported-shape', matches);
      const start = match.index + offset;
      if (!edits.has(factory)) edits.set(factory, []);
      edits.get(factory).push({ start, end: start + g.site.length, replacement: check.edit(g) });
    }
    if (Object.values(matches).some(n => n > 1)) return failure('ambiguous-gates', matches);
    if (Object.values(matches).some(n => n !== 1)) return failure('incomplete-gates', matches);
    const patched = [];
    for (const [factory, changes] of edits) {
      let { key, source } = factory;
      if (/\bimport\s*[.(]/.test(source)) return failure('unsupported-factory-import', matches);
      let boundary = source.length;
      for (const change of changes.sort((a, b) => b.start - a.start)) {
        if (change.end > boundary) return failure('overlapping-gates', matches);
        source = source.slice(0, change.start) + change.replacement + source.slice(change.end);
        boundary = change.start;
      }
      // A property function is still a function, never recast as a method.
      if (source.startsWith('function(')) source = JSON.stringify(key) + ':' + source;
      patched.push({ key, source });
    }
    return { ok: true, factories: patched, diagnostics: { reason: 'ready', matches } };
  }

  const scriptEntries = scripts => scripts.map(script => script.src).filter(url =>
    typeof url === 'string' && /^app:\/\/-\/assets\/\d+\.[a-f0-9]+\.js$/.test(url));
  const usesSplitGraph = scripts => scriptEntries(scripts).length > 12;
  async function prepare(options = {}) {
    const scripts = [...((options.document ?? root.document)?.scripts ?? [])];
    // The pinned adapter handles the earlier single-archive graph.
    if (!usesSplitGraph(scripts)) return null;
    const entries = scriptEntries(scripts);
    if (entries.length > 64 || new Set(entries).size !== entries.length) return failure('unsupported-rspack-entries');
    const location = options.location ?? root.location;
    if (location?.protocol !== 'app:' || location.host !== '-') return failure('unsupported-document-url');
    const read = options.fetchText ?? (async url => {
      const response = await root.fetch(url);
      if (!response.ok) throw Error('entry-read-failed');
      return response.text();
    });
    const rspack = root.__codexPlusNativeFastRspack;
    let candidate = null, bytes = 0;
    for (const url of entries) {
      const source = await read(url);
      if (typeof source !== 'string' || !source.length || (bytes += source.length) > 24 * 1024 * 1024)
        return failure('invalid-rspack-entries');
      if (!rspack.isRuntime(source)) continue;
      if (candidate) return failure('ambiguous-rspack-runtime');
      candidate = { source, url };
    }
    if (!candidate) return failure('missing-rspack-runtime');
    const url = rspack.registrationChunk(candidate.source, candidate.url);
    if (!entries.includes(url) || url === candidate.url) return failure('unsupported-rspack-register');
    const source = await read(url);
    // Only an inert, direct dependency of this same loader can carry the
    // registration callback. Never relocate relative imports or patch a loader.
    if (typeof source !== 'string' || source.length > 24 * 1024 * 1024
      || !/^export const __rspack_esm_ids=\[\d+\];export const __webpack_modules__=\{/.test(source)
      || /\bimport\b|__rspack_esm_runtime|__gaogeCodexNativeFastRuntime/.test(source)) return failure('unsupported-rspack-chunk');
    let planned;
    for (let attempt = 0; attempt < 50; attempt++) {
      const input = await (options.readRspackFactories ?? rspack.readFactories)(candidate.url, 1);
      planned = planFactories(input);
      if (planned.ok || options.readRspackFactories || attempt === 49
        || !['incomplete-gates', 'invalid-factories'].includes(planned.diagnostics.reason)) break;
      await new Promise(resolve => root.setTimeout(resolve, 100));
    }
    if (!planned.ok) return planned;
    // Retain Rspack's registration and caching order. A late duplicate chunk
    // is subject to the same reviewed factory table, as in the pinned adapter.
    const hook = [
      '\nexport const __rspack_esm_runtime = require => {',
      'const replacements={' + planned.factories.map(f => f.source).join(',') + '};',
      'require.m=new Proxy(require.m,{ set(target,key,value,receiver){',
      'if(Object.hasOwn(replacements,key)&&typeof value==="function"){',
      'const replacement=replacements[key];replacement.__codexPlusNativeFastOriginal=value;value=replacement;}',
      'return Reflect.set(target,key,value,receiver);}});',
      'for(const key of Object.keys(replacements))if(Object.hasOwn(require.m,key))require.m[key]=require.m[key];',
      'window.__codexPlusNativeFastCompiled="v1";window.__codexPlusNativeFastPatchState="patched";',
      'window.__codexPlusNativeFastModuleComplete?.();',
      '};',
    ].join('\n');
    return { ok: true, delivery: 'local-rspack', modules: [{ url, patchedSource: source + hook }],
      diagnostics: { reason: 'modules-prepared', rewriters: { fast: 'patched' }, matches: planned.diagnostics.matches } };
  }

  return { revision: 2, access, request, queued, prepare, planFactories, usesSplitGraph };
}
if (typeof module === 'object' && module.exports) module.exports = { createCodexManagedFast };
