'use strict';

const http = require('http');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT || 8080);
const TMDB_API_KEY = process.env.TMDB_API_KEY || '';
const PUBLIC_ORIGIN = 'https://zefovain.github.io';
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const REQUIRE_TELEGRAM_AUTH = String(process.env.REQUIRE_TELEGRAM_AUTH || 'false').toLowerCase() === 'true';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map(x => x.trim()).filter(Boolean);
const MAX_ROOMS = Number(process.env.MAX_ROOMS || 1000);
const MAX_USERS_PER_ROOM = Number(process.env.MAX_USERS_PER_ROOM || 30);
const rooms = new Map();
const animeRussianTitleCache = new Map();
const animeTranslationCache = new Map();
function cleanAnimeDescription(value) {
  return String(value || '')
    .replace(/\[\/?(?:[a-z_]+)(?:=[^\]]*)?\]/gi, '')
    .replace(/\[url=[^\]]+\]([\s\S]*?)\[\/url\]/gi, '$1')
    .replace(/\[character=\d+\]([\s\S]*?)\[\/character\]/gi, '$1')
    .replace(/\r/g, '')
    .trim();
}
async function translateAnimeText(value) {
  const source = String(value || '').trim();
  if (!source) return '';
  if (/[А-Яа-яЁё]/.test(source) && !/[A-Za-z]{4,}/.test(source)) return source;
  if (animeTranslationCache.has(source)) return animeTranslationCache.get(source);
  const translateChunk = async chunk => {
    try {
      const endpoint = new URL('https://translate.googleapis.com/translate_a/single');
      endpoint.searchParams.set('client', 'gtx');
      endpoint.searchParams.set('sl', 'auto');
      endpoint.searchParams.set('tl', 'ru');
      endpoint.searchParams.set('dt', 't');
      endpoint.searchParams.set('q', chunk);
      const response = await fetch(endpoint, { signal: AbortSignal.timeout(10000) });
      if (response.ok) {
        const data = await response.json();
        const translated = (data[0] || []).map(part => part?.[0] || '').join('').trim();
        if (translated && translated.toLowerCase() !== chunk.toLowerCase()) return translated;
      }
    } catch {}
    try {
      const endpoint = new URL('https://api.mymemory.translated.net/get');
      endpoint.searchParams.set('q', chunk.slice(0, 450));
      endpoint.searchParams.set('langpair', 'en|ru');
      const response = await fetch(endpoint, { signal: AbortSignal.timeout(10000) });
      if (response.ok) {
        const data = await response.json();
        const translated = String(data?.responseData?.translatedText || '').trim();
        if (translated && data?.responseStatus === 200 && translated.toLowerCase() !== chunk.toLowerCase()) {
          return translated.replace(/&quot;/g, '"').replace(/&#39;/g, "'");
        }
      }
    } catch {}
    return chunk;
  };
  const chunks = [];
  let rest = source;
  while (rest.length > 450) {
    let cut = rest.lastIndexOf(' ', 450);
    if (cut < 200) cut = 450;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  const translated = (await Promise.all(chunks.map(translateChunk))).join(' ').trim() || source;
  animeTranslationCache.set(source, translated);
  if (animeTranslationCache.size > 1500) animeTranslationCache.delete(animeTranslationCache.keys().next().value);
  return translated;
}
async function russianAnimeMetadata(anime) {
  const sourceTitles = [...new Set([
    anime.title_english, anime.title,
    ...(Array.isArray(anime.title_synonyms) ? anime.title_synonyms : []),
    ...(Array.isArray(anime.titles) ? anime.titles.map(item => item?.title) : [])
  ].map(value => String(value || '').trim()).filter(Boolean))];
  const fallbackTitle = sourceTitles[0] || '';
  const cacheKey = String(anime.mal_id || fallbackTitle);
  if (animeRussianTitleCache.has(cacheKey)) return animeRussianTitleCache.get(cacheKey);
  const normalized = value => String(value || '').toLocaleLowerCase().replace(/[^\\p{L}\\p{N}]+/gu, ' ').trim();
  let metadata = { title: fallbackTitle, overview: '' };
  // Shikimori often uses the same numeric ID as MAL; try the exact ID first.
  try {
    const directUrl = new URL('https://shikimori.one/api/animes/' + encodeURIComponent(anime.mal_id));
    directUrl.searchParams.set('locale', 'ru');
    const directResponse = await fetch(directUrl, {
      headers: { 'User-Agent': 'WatchTogether/1.0 (anime localization)' },
      signal: AbortSignal.timeout(8000)
    });
    if (directResponse.ok) {
      const direct = await directResponse.json();
      if (direct?.russian) metadata.title = String(direct.russian).trim();
      metadata.overview = cleanAnimeDescription(direct?.description || direct?.description_ru || '');
    }
  } catch (error) {
    console.warn('Direct Shikimori lookup failed:', error?.message || error);
  }
  if (!metadata.overview || metadata.title === fallbackTitle) {
    for (const sourceTitle of sourceTitles) {
      try {
        const lookup = new URL('https://shikimori.one/api/animes');
        lookup.searchParams.set('search', sourceTitle);
        lookup.searchParams.set('limit', '10');
        const response = await fetch(lookup, {
          headers: { 'User-Agent': 'WatchTogether/1.0 (anime localization)' },
          signal: AbortSignal.timeout(8000)
        });
        if (!response.ok) continue;
        const matches = await response.json();
        const items = Array.isArray(matches) ? matches : [];
        const exact = items.find(item =>
          Number(item.myanimelist_id || item.mal_id || item.id || 0) === Number(anime.mal_id) ||
          [item.name, item.english, item.russian, ...(item.synonyms || [])]
            .some(value => normalized(value) === normalized(sourceTitle))
        );
        const selected = exact || items.find(item => item?.russian);
        if (!selected) continue;
        if (selected.russian) metadata.title = String(selected.russian).trim();
        if (!metadata.overview) metadata.overview = cleanAnimeDescription(selected.description || selected.description_ru || '');
        if (metadata.overview && metadata.title !== fallbackTitle) break;
      } catch (error) {
        console.warn('Anime metadata lookup failed:', error?.message || error);
      }
    }
  }
  if (metadata.overview) metadata.overview = await translateAnimeText(metadata.overview);
  else if (anime.synopsis) metadata.overview = await translateAnimeText(anime.synopsis);
  animeRussianTitleCache.set(cacheKey, metadata);
  if (animeRussianTitleCache.size > 1000) animeRussianTitleCache.delete(animeRussianTitleCache.keys().next().value);
  return metadata;
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin || '';
  if (origin === PUBLIC_ORIGIN) {
    res.setHeader('Access-Control-Allow-Origin', PUBLIC_ORIGIN);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const url = new URL(req.url, 'http://localhost');
  const json = (status, data) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(data));
  };
  if (url.pathname === '/health' || url.pathname === '/') {
    return json(200, { ok: true, service: 'watchtogether', rooms: rooms.size, catalog: true });
  }
  // AniLibria / AniLiberty public API v1 proxy
  const aniBase = 'https://aniliberty.top/api/v1';
  const aniJson = async (path) => {
    const response = await fetch(aniBase + path, {
      headers: { 'Accept': 'application/json', 'User-Agent': 'WatchTogether/1.0' },
      signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) throw new Error('AniLibria API ответил: HTTP ' + response.status);
    return response.json();
  };
  const aniData = body => body && body.data !== undefined ? body.data : body;
  const aniImage = image => {
    if (!image) return '';
    if (typeof image === 'string') return image.startsWith('/') ? 'https://anilibria.top' + image : image;
    const value = image.src || image.url || image.original || image.x512 || image.x256 || image.preview || '';
    return value && value.startsWith('/') ? 'https://anilibria.top' + value : value;
  };
  const aniRelease = release => {
    const status = String(release.status?.value || release.status?.description || release.status || '').toLowerCase();
    return {
      id: release.id,
      title: release.name?.main || release.name || 'Без названия',
      originalTitle: release.name?.english || '',
      overview: release.description || '',
      poster: aniImage(release.poster),
      year: release.year || '',
      rating: release.rating?.average || 0,
      episodes: release.episodes_total || (Array.isArray(release.episodes) ? release.episodes.length : 0) || null,
      alias: release.alias || '',
      isOngoing: !!(release.is_ongoing || release.is_airing || release.is_in_production || /ongoing|онгоинг|выходит|в эфире/.test(status))
    };
  };
  if (req.method === 'GET' && url.pathname === '/api/anilibria') {
    try {
      const q = String(url.searchParams.get('q') || '').trim().slice(0, 100);
      const page = Math.max(1, Math.min(2000, Number(url.searchParams.get('page')) || 1));
      let list = [];
      let totalPages = 1;
      if (q) {
        // The quick-search endpoint is intentionally capped at about 20 matches.
        const raw = await aniJson('/app/search/releases?query=' + encodeURIComponent(q));
        const data = aniData(raw);
        list = Array.isArray(data) ? data : (data?.items || data?.releases || []);
      } else {
        // Browse the complete AniLibria catalog instead of only the latest releases.
        const catalogUrl = new URL(aniBase + '/anime/catalog/releases');
        catalogUrl.searchParams.set('page', String(page));
        catalogUrl.searchParams.set('limit', '20');
        const response = await fetch(catalogUrl, {
          headers: { 'Accept': 'application/json', 'User-Agent': 'WatchTogether/1.0' },
          signal: AbortSignal.timeout(12000)
        });
        if (!response.ok) throw new Error('AniLibria API ответил: HTTP ' + response.status);
        const catalog = await response.json();
        list = Array.isArray(catalog?.data) ? catalog.data : [];
        totalPages = Number(catalog?.meta?.pagination?.total_pages) || 1;
      }
      return json(200, {
        page, total_pages: totalPages,
        results: list.map(aniRelease)
      });
    } catch (error) {
      console.error('AniLibria catalog error:', error);
      return json(502, { error: 'Не удалось загрузить каталог AniLibria. ' + String(error?.message || '') });
    }
  }
  const aniReleaseMatch = req.method === 'GET' && url.pathname.match(/^\/api\/anilibria\/release\/([a-zA-Z0-9_-]+)$/);
  if (aniReleaseMatch) {
    try {
      const raw = await aniJson('/anime/releases/' + encodeURIComponent(aniReleaseMatch[1]));
      const release = aniData(raw);
      if (!release || typeof release !== 'object') return json(404, { error: 'Аниме не найдено в AniLibria' });
      return json(200, {
        ...aniRelease(release),
        episodes: (Array.isArray(release.episodes) ? release.episodes :
          Array.isArray(release.episodes?.data) ? release.episodes.data :
          Array.isArray(release.episodes?.items) ? release.episodes.items : [])
          .filter(ep => ep && ep.id)
          .map(ep => ({
            id: ep.id,
            number: ep.ordinal ?? ep.episode ?? ep.sort_order ?? 0,
            title: ep.name || ep.name_english || '',
            duration: ep.duration || 0
          }))
      });
    } catch (error) {
      console.error('AniLibria release error:', error);
      return json(502, { error: 'Не удалось загрузить серии AniLibria. ' + String(error?.message || '') });
    }
  }
  const aniEpisodeMatch = req.method === 'GET' && url.pathname.match(/^\/api\/anilibria\/episode\/([a-f0-9-]{36})$/i);
  if (aniEpisodeMatch) {
    try {
      const raw = await aniJson('/anime/releases/episodes/' + encodeURIComponent(aniEpisodeMatch[1]));
      const episode = aniData(raw);
      const stream = episode?.hls_1080 || episode?.hls_720 || episode?.hls_480;
      if (!stream || !validHttpsUrl(stream)) return json(404, { error: 'Для этой серии пока нет доступного HLS-видео' });
      return json(200, { url: stream, title: episode.name || 'AniLibria' });
    } catch (error) {
      console.error('AniLibria episode error:', error);
      return json(502, { error: 'Не удалось получить видео серии AniLibria. ' + String(error?.message || '') });
    }
  }
  // Resolve Kodik embeds to a direct HLS stream for the synchronized local player.
  const kodikDecode = value => {
    const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    for(let shift=0;shift<26;shift++){
      const shifted=String(value).replace(/[A-Za-z]/g,ch=>{
        const pos=alphabet.indexOf(ch.toUpperCase());
        const decoded=alphabet[(pos+shift)%26];
        return ch===ch.toLowerCase()?decoded.toLowerCase():decoded;
      });
      try{
        const decoded=Buffer.from(shifted,'base64').toString('utf8');
        if(decoded.startsWith('//')||decoded.startsWith('http'))return decoded.startsWith('//')?'https:'+decoded:decoded;
      }catch{}
    }
    throw new Error('Не удалось расшифровать ссылку Kodik');
  };
  if(req.method==='GET' && url.pathname==='/api/kodik/resolve'){
    try{
      const embedUrl=String(url.searchParams.get('url')||'');
      const embed=new URL(embedUrl);
      const parts=embed.pathname.split('/').filter(Boolean);
      if(embed.protocol!=='https:'||embed.hostname!=='kodikplayer.com'||parts.length<3||!['serial','seria','video','episode'].includes(parts[0])||!parts.slice(1).every(x=>/^[\w-]+$/.test(x))){
        return json(400,{error:'Некорректная ссылка Kodik'});
      }
      const pageResponse=await fetch(embed.href,{headers:{'User-Agent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130 Safari/537.36','Referer':'https://animego.work/','Accept-Language':'ru-RU,ru;q=0.9'},signal:AbortSignal.timeout(15000)});
      if(!pageResponse.ok)throw new Error('Kodik embed ответил: HTTP '+pageResponse.status);
      const page=await pageResponse.text();
      const singleParams=(page.match(/urlParams\s*=\s*'((?:\\.|[^'\\])*)'/)||[])[1];
      const doubleParams=(page.match(/urlParams\s*=\s*"((?:\\.|[^"\\])*)"/)||[])[1];
      let rawParams=singleParams;
      if(rawParams===undefined&&doubleParams!==undefined){
        try{rawParams=JSON.parse('"'+doubleParams+'"')}catch{rawParams=doubleParams.replace(/\\"/g,'"').replace(/\\\\/g,'\\')}
      }
      if(rawParams===undefined)throw new Error('Kodik не передал подписи urlParams');
      let params;
      try {
        params = JSON.parse(rawParams);
      } catch (parseError) {
        // Kodik sometimes serves urlParams as a JavaScript object literal
        // (unquoted keys / single-quoted values) rather than strict JSON.
        // Normalize only this data structure; never evaluate remote script text.
        let normalized = String(rawParams).trim()
          .replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":')
          .replace(/'((?:\\.|[^'\\])*)'/g, (_match, value) =>
            JSON.stringify(value.replace(/\\'/g, "'").replace(/\\\\/g, "\\"))
          )
          .replace(/,\s*([}\]])/g, '$1');
        try {
          params = JSON.parse(normalized);
        } catch (normalizedError) {
          throw new Error('Kodik передал urlParams в неизвестном формате: ' +
            String(rawParams).slice(0, 120) + ' (' + normalizedError.message + ')');
        }
      }
      if (!params || typeof params !== 'object' || Array.isArray(params)) {
        throw new Error('Kodik передал пустые или некорректные параметры urlParams');
      }
      const video={};
      for(const match of page.matchAll(/\.(type|hash|id)\s*=\s*['"]([^'"]+)['"]/g))if(!video[match[1]])video[match[1]]=match[2];
      if(!video.type||!video.hash||!video.id)throw new Error('В странице Kodik не найдены данные серии');
      const scriptPath=(page.match(/['"]((?:\/assets\/js\/app\.player[^'"]+|\/assets\/js\/[^'"]+\.js))['"]/i)||[])[1];
      if(!scriptPath)throw new Error('Не найден скрипт видеоплеера Kodik');
      const scriptResponse=await fetch(new URL(scriptPath,embed.origin),{headers:{'User-Agent':'Mozilla/5.0','Referer':embed.href},signal:AbortSignal.timeout(12000)});
      if(!scriptResponse.ok)throw new Error('Не удалось загрузить скрипт Kodik');
      const script=await scriptResponse.text();
      const encodedPath=(script.match(/url:\s*atob\(["']([^"']+)["']\)/)||[])[1];
      if(!encodedPath)throw new Error('В скрипте Kodik не найден адрес API');
      const postPath=Buffer.from(encodedPath,'base64').toString('utf8');
      if(!postPath.startsWith('/')||postPath.startsWith('//'))throw new Error('Kodik вернул неизвестный адрес API');
      let decodedRef='';
      try { decodedRef=decodeURIComponent(String(params.ref||'')); }
      catch { throw new Error('Kodik передал некорректный параметр ref'); }
      if(!decodedRef)throw new Error('Kodik не передал обязательный параметр ref');
      const postData=new URLSearchParams({
        hash:video.hash,id:video.id,type:video.type,d:String(params.d||''),d_sign:String(params.d_sign||''),
        pd:String(params.pd||''),pd_sign:String(params.pd_sign||''),
        ref:decodedRef,ref_sign:String(params.ref_sign||''),
        bad_user:'true',cdn_is_working:'true'
      });
      const answer=await fetch(new URL(postPath,embed.origin),{method:'POST',headers:{
        'User-Agent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130 Safari/537.36',
        'Content-Type':'application/x-www-form-urlencoded','Referer':embed.href,'Origin':embed.origin,
        'X-Requested-With':'XMLHttpRequest','Accept':'application/json, text/javascript, */*; q=0.01'
      },body:postData,signal:AbortSignal.timeout(15000)});
      const answerText = await answer.text();
      if(!answer.ok)throw new Error('Kodik API ответил: HTTP '+answer.status+(answerText?' — '+answerText.slice(0,180).replace(/\s+/g,' '):''));
      let data;
      try {
        data = JSON.parse(answerText);
      } catch (jsonError) {
        const normalized = answerText.trim()
          .replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":')
          .replace(/'((?:\\.|[^'\\])*)'/g, (_match, value) =>
            JSON.stringify(value.replace(/\\'/g, "'").replace(/\\\\/g, "\\"))
          )
          .replace(/,\s*([}\]])/g, '$1');
        try {
          data = JSON.parse(normalized);
        } catch (normalizedError) {
          throw new Error('Ответ API Kodik не является JSON: ' +
            answerText.slice(0, 160).replace(/\s+/g, ' ') +
            ' (' + normalizedError.message + ')');
        }
      }
      const variants=Object.entries(data?.links||{}).sort((a,b)=>Number(b[0])-Number(a[0]));
      let stream='';
      for(const [,items] of variants){
        const src=items?.[0]?.src;
        if(!src)continue;
        stream=/^https?:\/\//i.test(src)||src.startsWith('//')?src:kodikDecode(src);
        break;
      }
      if(!stream)throw new Error(data?.error||'Kodik не вернул видеопоток');
      const streamUrl=new URL(stream.startsWith('//')?'https:'+stream:stream);
      if(streamUrl.protocol!=='https:'||!(streamUrl.hostname==='solodcdn.com'||streamUrl.hostname.endsWith('.solodcdn.com'))){
        throw new Error('Kodik вернул неподдерживаемый видеосервер: '+streamUrl.hostname);
      }
      if(!streamUrl.pathname.includes(':hls:manifest.m3u8'))throw new Error('Kodik не вернул HLS-плейлист');
      const proxyUrl='https://watchtogether-0hhl.onrender.com/api/kodik/proxy?u='+encodeURIComponent(streamUrl.href);
      res.writeHead(200,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','access-control-allow-origin':origin||PUBLIC_ORIGIN,'vary':'Origin'});
      return res.end(JSON.stringify({url:proxyUrl,quality:'auto'}));
    }catch(error){
      console.error('Kodik resolve error:',error?.message||error);
      return json(502,{error:'Не удалось подключить общий видеоплеер Kodik: '+String(error?.message||error)});
    }
  }
  if((req.method==='GET'||req.method==='HEAD') && url.pathname==='/api/kodik/proxy'){
    try{
      const target=new URL(String(url.searchParams.get('u')||''));
      if(target.protocol!=='https:'||!(target.hostname==='solodcdn.com'||target.hostname.endsWith('.solodcdn.com'))||target.href.length>4096){
        res.writeHead(400);return res.end('Invalid Kodik stream URL');
      }
      const headers={'User-Agent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130 Safari/537.36','Referer':'https://kodikplayer.com/','Origin':'https://kodikplayer.com'};
      if(req.headers.range)headers.Range=req.headers.range;
      // Apply the timeout only while establishing the upstream connection.
      // A video response may legitimately remain open for much longer than 30 seconds.
      const upstreamController = new AbortController();
      const upstreamTimer = setTimeout(() => upstreamController.abort(
        new DOMException('Kodik connection timed out', 'TimeoutError')
      ), 15000);
      let upstream;
      try {
        upstream = await fetch(target.href, {
          method: req.method,
          headers,
          signal: upstreamController.signal
        });
      } finally {
        clearTimeout(upstreamTimer);
      }
      const contentType=upstream.headers.get('content-type')||'application/octet-stream';
      const outHeaders={'content-type':contentType,'cache-control':'no-store','access-control-allow-origin':origin||PUBLIC_ORIGIN,'access-control-allow-headers':'Range','access-control-expose-headers':'Content-Length,Content-Range,Accept-Ranges'};
      for(const key of ['content-length','content-range','accept-ranges'])if(upstream.headers.get(key))outHeaders[key]=upstream.headers.get(key);
      if(!upstream.ok){res.writeHead(upstream.status,outHeaders);return res.end()}
      if(/mpegurl|\.m3u8/i.test(contentType)||/manifest\.m3u8/i.test(target.pathname)){
        let playlist=await upstream.text();
        const proxy=u=>'https://watchtogether-0hhl.onrender.com/api/kodik/proxy?u='+encodeURIComponent(new URL(u,target).href);
        playlist=playlist.split(/\r?\n/).map(line=>{
          const trimmed=line.trim();
          if(!trimmed)return line;
          if(trimmed.startsWith('#'))return line.replace(/URI="([^"]+)"/g,(_m,value)=>'URI="'+proxy(value)+'"');
          return proxy(trimmed);
        }).join('\n');
        outHeaders['content-type']='application/vnd.apple.mpegurl; charset=utf-8';
        delete outHeaders['content-length'];
        res.writeHead(200,outHeaders);return res.end(playlist);
      }
      res.writeHead(upstream.status,outHeaders);
      if(req.method==='HEAD'||!upstream.body)return res.end();
      // pipeline() forwards stream errors and prevents an aborted upstream body
      // from becoming an unhandled Readable 'error' event.
      const { pipeline } = require('stream/promises');
      const { Readable } = require('stream');
      await pipeline(Readable.fromWeb(upstream.body), res);
    }catch(error){
      console.error('Kodik proxy error:',error?.message||error);
      if(!res.headersSent){
        res.writeHead(502,{'content-type':'text/plain; charset=utf-8','access-control-allow-origin':origin||PUBLIC_ORIGIN});
        res.end('Kodik stream proxy error');
      } else if (!res.destroyed) {
        // The headers may already be sent; close this response without
        // re-emitting the upstream stream error on the server process.
        res.destroy();
      }
    }
    return;
  }
  // AnimeGO public catalog and player metadata.
  const animeGoBase = 'https://animego.work';
  const animeGoText = value => String(value || '').replace(/<script\b[\s\S]*?<\/script>/gi,' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi,' ').replace(/<[^>]*>/g,' ')
    .replace(/&nbsp;|&#160;/gi,' ').replace(/&amp;/gi,'&').replace(/&quot;/gi,'"')
    .replace(/&#39;|&apos;/gi,"'").replace(/&lt;/gi,'<').replace(/&gt;/gi,'>')
    .replace(/\s+/g,' ').trim();
  const animeGoFetch = async path => {
    const response = await fetch(animeGoBase + path, {
      headers: { 'User-Agent':'Mozilla/5.0 (compatible; WatchTogether/1.0)', 'Accept-Language':'ru-RU,ru;q=0.9' },
      signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) throw new Error('AnimeGO ответил: HTTP '+response.status);
    return response.text();
  };
  const animeGoAbsolute = value => { try { const decoded=String(value||'').replace(/&amp;/gi,'&').replace(/&#38;|&#x26;/gi,'&').replace(/&quot;/gi,'"').replace(/&#39;|&apos;/gi,"'"); return new URL(decoded, animeGoBase).href; } catch { return ''; } };
  const animeGoCards = html => {
    // Ignore navigation links before the page heading: they are not catalog cards.
    const heading = html.search(/<h1\b/i);
    const pageHtml = heading >= 0 ? html.slice(heading) : html;
    const found = new Map();
    const re = /<a\b([^>]*?)href\s*=\s*["']([^"'#?]+\.html(?:\?[^"']*)?)["']([^>]*)>([\s\S]*?)<\/a>/gi;
    let m, previousEnd = 0;
    while ((m = re.exec(pageHtml))) {
      const href = m[2];
      if (!href || /^(?:javascript:|#)/i.test(href)) continue;
      const title = animeGoText(m[4]);
      const url = animeGoAbsolute(href);
      const id = url.replace(animeGoBase + '/', '').replace(/\.html(?:\?.*)?$/, '');
      if (!title || title.length < 2 || title.length > 180 || !id || found.has(id)) {
        previousEnd = re.lastIndex;
        continue;
      }
      // Only inspect markup since the previous release link, not a page-wide window.
      const cardChunk = pageHtml.slice(previousEnd, re.lastIndex);
      const images = [...cardChunk.matchAll(/<img\b[^>]*>/gi)];
      let poster = '';
      if (images.length) {
        const attrs = images[images.length - 1][0];
        const imageSrc = (attrs.match(/\b(?:data-src|data-original|data-lazy-src|src)\s*=\s*["']([^"']+)["']/i) || [])[1];
        if (imageSrc && !/^data:/i.test(imageSrc)) poster = animeGoAbsolute(imageSrc.startsWith('//') ? 'https:' + imageSrc : imageSrc);
      }
      const cardText = animeGoText(pageHtml.slice(Math.max(0, m.index - 900), Math.min(pageHtml.length, re.lastIndex + 900)));
      const isOngoing = /онгоинг|ongoing|выходит\s+(?:сейчас|еженедельно)|выходят\s+серии/i.test(cardText);
      found.set(id, { id, title, poster, url, isOngoing });
      previousEnd = re.lastIndex;
    }
    return [...found.values()];
  };
  if (req.method==='GET' && url.pathname==='/api/animego') {
    try {
      const page=Math.max(1,Math.min(500,Number(url.searchParams.get('page'))||1));
      const q=String(url.searchParams.get('q')||'').trim().slice(0,100);
      const path=q?'/index.php?do=search&subaction=search&story='+encodeURIComponent(q):(page>1?'/page/'+page+'/':'/');
      const html=await animeGoFetch(path);
      let results=animeGoCards(html);
      if(q && !results.length) results=animeGoCards(await animeGoFetch('/')).filter(x=>x.title.toLocaleLowerCase('ru').includes(q.toLocaleLowerCase('ru')));
      const pages=[...html.matchAll(/(?:\/page\/|[?&](?:cstart|page)=)(\d+)/gi)].map(x=>Number(x[1])).filter(Number.isFinite);
      return json(200,{page,total_pages:Math.max(page,...pages,1),results});
    } catch(error) {
      console.error('AnimeGO catalog error:',error);
      return json(502,{error:'Не удалось загрузить каталог AnimeGO. '+String(error?.message||'')});
    }
  }
  const animeGoExtractPlayers = html => {
    const players = [];
    const seen = new Set();
    const iframeRe = /<iframe\b([^>]*)>/gi;
    let match;
    while ((match = iframeRe.exec(html))) {
      const attrs = match[1];
      const src = (attrs.match(/(?:data-src|data-lazy-src|src)\s*=\s*["']([^"']+)["']/i) || [])[1];
      if (!src) continue;
      const playerUrl = animeGoAbsolute(src.startsWith('//') ? 'https:' + src : src);
      if (!playerUrl || !/^https:\/\//i.test(playerUrl) || seen.has(playerUrl)) continue;
      seen.add(playerUrl);
      const label = (attrs.match(/title\s*=\s*["']([^"']+)["']/i) || [])[1] || ('Плеер ' + (players.length + 1));
      players.push({ label: animeGoText(label), url: playerUrl, host: new URL(playerUrl).hostname });
    }
    return players;
  };
  const animeGoExtractEpisodes = (html, releaseId) => {
    const found = new Map();
    const linkRe = /<a\b([^>]*)href\s*=\s*["']([^"'<>]+)["']([^>]*)>([\s\S]*?)<\/a>/gi;
    let match;
    while ((match = linkRe.exec(html))) {
      const attrs = match[1] + ' ' + match[3];
      const href = match[2].trim();
      const label = animeGoText(match[4]) || (attrs.match(/aria-label\s*=\s*["']([^"']+)["']/i) || [])[1] || '';
      if (!href || href.startsWith('#') || /^javascript:/i.test(href)) continue;
      const absolute = animeGoAbsolute(href);
      let parsed;
      try { parsed = new URL(absolute); } catch { continue; }
      if (parsed.origin !== new URL(animeGoBase).origin || parsed.pathname.replace(/\/$/, '') === ('/' + releaseId + '.html') && !parsed.search) continue;
      const numericLabel = /^\d+(?:\.\d+)?$/.test(label);
      const episodeLike = /сер(?:ия|ии|ию|\.)|эпизод|episode|(?:^|\/)ep(?:isode)?[-_/]?[0-9]+|(?:^|\/)series?[-_/]?[0-9]+/i.test(label + ' ' + parsed.pathname);
      if (!episodeLike && !numericLabel) continue;
      if (found.has(absolute)) continue;
      const numberMatch = (label + ' ' + parsed.pathname).match(/(?:сер(?:ия|ии|ию|\.)?\s*|эпизод\s*|episode[-_ ]?|ep[-_ ]?)(\d+(?:\.\d+)?)/i) || (numericLabel ? [null, label] : null);
      found.set(absolute, {
        url: absolute,
        number: numberMatch ? numberMatch[1] : String(found.size + 1),
        title: label && !numericLabel ? label.slice(0, 140) : ''
      });
    }
    return [...found.values()].sort((a, b) => Number(a.number) - Number(b.number));
  };
  const animeGoDetailMatch=req.method==='GET' && url.pathname.match(/^\/api\/animego\/release\/(.+)$/);
  if(animeGoDetailMatch) {
    try {
      const id=decodeURIComponent(animeGoDetailMatch[1]).replace(/^\/+|\/+$/g,'').slice(0,220);
      if(!/^[a-zA-Z0-9_-]+$/.test(id)) return json(400,{error:'Некорректный ID AnimeGO'});
      const html=await animeGoFetch('/'+id+'.html');
      const titleMatch=html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
      const title=animeGoText(titleMatch?titleMatch[1]:id);
      const descriptionMatch=html.match(/<div[^>]*class=["'][^"']*(?:description|full-text|text)["'][^>]*>([\s\S]{30,3000}?)<\/div>/i);
      const overview=descriptionMatch?animeGoText(descriptionMatch[1]).slice(0,1500):'';
      const players=animeGoExtractPlayers(html).filter(player=>{
        try { const host=new URL(player.url).hostname.toLowerCase(); return host==='kodikplayer.com'||host.endsWith('.kodikplayer.com'); }
        catch { return false; }
      });
      // AnimeGO embeds Kodik players by season/translation. Read the episode
      // selector from the first Kodik player and expose every available episode.
      let kodikEpisodes=[];
      for(const player of players){
        try{
          const playerResponse=await fetch(player.url,{
            headers:{'User-Agent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130 Safari/537.36','Referer':animeGoBase+'/','Accept-Language':'ru-RU,ru;q=0.9'},
            signal:AbortSignal.timeout(12000)
          });
          if(!playerResponse.ok)continue;
          const playerHtml=await playerResponse.text();
          // Read the episode count only from Kodik's real episode selector.
          // Searching the whole HTML for "episode ... number" also catches
          // unrelated script/config values (for example 500), creating fake episodes.
          const seriesBoxStart=playerHtml.search(/<div\b[^>]*class=["'][^"']*\bserial-series-box\b/i);
          const seriesBoxHtml=seriesBoxStart>=0?playerHtml.slice(seriesBoxStart,seriesBoxStart+50000):'';
          const selector=seriesBoxHtml.match(/<select\b[^>]*>([\s\S]*?)<\/select>/i);
          const optionMatches=selector?[...selector[1].matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/gi)]:[];
          const episodeOptions=optionMatches.map((option,index)=>{
            const attrs=option[1]||'';
            const label=animeGoText(option[2]);
            const value=(attrs.match(/\bvalue\s*=\s*["']([^"']+)["']/i)||[])[1]||'';
            const labelNumber=label.match(/(?:^|[^0-9])(\d{1,4})(?:[^0-9]|$)/);
            const valueNumber=value.match(/^\d{1,4}$/);
            return labelNumber?Number(labelNumber[1]):(valueNumber?Number(value):index+1);
          }).filter(number=>Number.isInteger(number)&&number>0);
          const episodeCount=episodeOptions.length;
          if(episodeCount>0&&episodeCount<=3000){
            const base=new URL(player.url);
            const seasonMatch=playerHtml.match(/(?:season|сезон)[^0-9]{0,12}(\d+)/i);
            const season=seasonMatch?Number(seasonMatch[1]):1;
            kodikEpisodes=episodeOptions.map((episodeNumber)=>{
              const episodeUrl=new URL(base.href);
              episodeUrl.searchParams.set('season',String(season));
              episodeUrl.searchParams.set('episode',String(episodeNumber));
              return {number:episodeNumber,title:'',kodikUrl:episodeUrl.href,player:player.label||'Kodik'};
            });
            break;
          }
        }catch(error){console.warn('AnimeGO Kodik episode list error:',error);}
      }
      const episodes=kodikEpisodes;
      const isOngoing=/статус\s*:\s*онгоинг|\bongoing\b|\bонгоинг\b/i.test(animeGoText(html).slice(0,10000));
      return json(200,{id,title,overview,url:animeGoBase+'/'+id+'.html',players,episodes,isOngoing});
    } catch(error) {
      console.error('AnimeGO detail error:',error);
      return json(502,{error:'Не удалось загрузить страницу AnimeGO. '+String(error?.message||'')});
    }
  }
  if(req.method==='GET' && url.pathname==='/api/animego/episode') {
    try {
      const rawUrl=String(url.searchParams.get('url')||'');
      const episodeUrl=new URL(rawUrl);
      const animeGoOrigin=new URL(animeGoBase).origin;
      if(episodeUrl.protocol!=='https:' || episodeUrl.origin!==animeGoOrigin ||
        episodeUrl.username || episodeUrl.password || !episodeUrl.pathname.startsWith('/') ||
        (episodeUrl.pathname.includes('\\') || /[\x00-\x1f]/.test(episodeUrl.pathname)) ||
        episodeUrl.pathname.split('/').some(part=>part==='..')) {
        return json(400,{error:'Некорректная ссылка серии AnimeGO'});
      }
      const html=await animeGoFetch(episodeUrl.pathname+episodeUrl.search);
      const players=animeGoExtractPlayers(html);
      return json(200,{players,url:episodeUrl.href});
    } catch(error) {
      console.error('AnimeGO episode error:',error);
      return json(502,{error:'Не удалось загрузить плееры серии AnimeGO. '+String(error?.message||'')});
    }
  }
  // Jut.su public catalog metadata proxy. Playback remains on the official site;
  // this endpoint does not authenticate or bypass Jutsu+ restrictions.
  // AniMedia public catalog metadata proxy. Playback is opened on the official site.
  const aniMediaBase = 'https://ani-media.online';
  const aniMediaText = value => String(value || '')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ').replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/\s+/g, ' ').trim();
  const aniMediaFetch = async path => {
    const response = await fetch(aniMediaBase + path, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; WatchTogether/1.0)', 'Accept-Language': 'ru-RU,ru;q=0.9' },
      signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) throw new Error('AniMedia ответил: HTTP ' + response.status);
    const bytes = await response.arrayBuffer();
    const contentType = response.headers.get('content-type') || '';
    const charset = (contentType.match(/charset\s*=\s*["']?([^;"'\s]+)/i) || [])[1] || 'utf-8';
    let html;
    try { html = new TextDecoder(charset).decode(bytes); }
    catch { html = new TextDecoder('utf-8').decode(bytes); }
    if ((html.match(/�/g) || []).length > 4) {
      try {
        const legacy = new TextDecoder('windows-1251').decode(bytes);
        if ((legacy.match(/[А-Яа-яЁё]/g) || []).length > (html.match(/[А-Яа-яЁё]/g) || []).length) html = legacy;
      } catch {}
    }
    return html;
  };
  const aniMediaAbsolute = value => {
    try { return new URL(value, aniMediaBase).href; } catch { return ''; }
  };
  const aniMediaParseCards = html => {
    const found = new Map();
    const linkRe = /<a\b([^>]*?)href\s*=\s*["']([^"']*\/anime-seriali\/[^"'?#]*?\.html(?:\?[^"']*)?)["']([^>]*)>([\s\S]*?)<\/a>/gi;
    let match;
    while ((match = linkRe.exec(html))) {
      const href = match[2];
      const title = aniMediaText(match[4]);
      if (!title || title.length < 2 || title.length > 180) continue;
      const imageMatch = match[4].match(/<img\b[^>]*?(?:src|data-src|data-original|data-lazy-src)\s*=\s*["']([^"']+)["']/i)
        || html.slice(Math.max(0, match.index - 1800), match.index).match(/<img\b[^>]*?(?:src|data-src|data-original|data-lazy-src)\s*=\s*["']([^"']+)["'][^>]*>/i);
      let poster = imageMatch ? aniMediaAbsolute(imageMatch[1]) : '';
      const urlValue = aniMediaAbsolute(href);
      const idMatch = href.match(/\/(\d+)-([^/?#]+)\.html/i);
      const id = idMatch ? idMatch[1] + '-' + idMatch[2] : urlValue;
      if (!found.has(id)) found.set(id, { id, title, poster, url: urlValue });
    }
    return [...found.values()];
  };
  if (req.method === 'GET' && url.pathname === '/api/animedia') {
    try {
      const page = Math.max(1, Math.min(500, Number(url.searchParams.get('page')) || 1));
      const q = String(url.searchParams.get('q') || '').trim().slice(0, 100);
      let path = '/anime-seriali/' + (page > 1 ? 'page/' + page + '/' : '');
      if (q) path = '/index.php?do=search&subaction=search&story=' + encodeURIComponent(q);
      const html = await aniMediaFetch(path);
      let results = aniMediaParseCards(html);
      if (q && !results.length) {
        const fallback = await aniMediaFetch('/anime-seriali/');
        results = aniMediaParseCards(fallback).filter(item => item.title.toLocaleLowerCase('ru').includes(q.toLocaleLowerCase('ru')));
      }
      const pageNumbers = [...html.matchAll(/(?:\/page\/|[?&](?:cstart|page)=)(\d+)/gi)].map(x => Number(x[1])).filter(Number.isFinite);
      return json(200, { page, total_pages: Math.max(page, ...pageNumbers, 1), results });
    } catch (error) {
      console.error('AniMedia catalog error:', error);
      return json(502, { error: 'Не удалось загрузить каталог AniMedia. ' + String(error?.message || '') });
    }
  }
  const aniMediaDetailMatch = req.method === 'GET' && url.pathname.match(/^\/api\/animedia\/release\/(.+)$/);
  if (aniMediaDetailMatch) {
    try {
      const id = decodeURIComponent(aniMediaDetailMatch[1]).slice(0, 220);
      const html = await aniMediaFetch('/anime-seriali/' + id + '.html');
      const titleMatch = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
      const title = aniMediaText(titleMatch ? titleMatch[1] : id.replace(/^\d+-/, '').replace(/-/g, ' '));
      const descriptionMatch = html.match(/(?:Описание сюжета|Описание|Сюжет)[\s\S]{0,700}?<(?:p|div)\b[^>]*>([\s\S]{30,1800}?)<\/(?:p|div)>/i);
      const overview = descriptionMatch ? aniMediaText(descriptionMatch[1]).slice(0, 1500) : '';
      const episodes = [];
      const seen = new Set();
      const episodeRe = /<a\b([^>]*?)href\s*=\s*["']([^"']+)["']([^>]*)>([\s\S]*?)<\/a>/gi;
      let ep;
      while ((ep = episodeRe.exec(html))) {
        const label = aniMediaText(ep[4]);
        const href = aniMediaAbsolute(ep[2]);
        if (!label || !href || !/(серия|эпизод|episode|сезон|озвучк|смотреть)/i.test(label + ' ' + ep[2])) continue;
        if (seen.has(href)) continue;
        seen.add(href);
        episodes.push({ number: episodes.length + 1, title: label.slice(0, 160), url: href });
      }
      return json(200, { id, title, overview, url: aniMediaBase + '/anime-seriali/' + id + '.html', episodes });
    } catch (error) {
      console.error('AniMedia detail error:', error);
      return json(502, { error: 'Не удалось загрузить страницу AniMedia. ' + String(error?.message || '') });
    }
  }
  if (req.method === 'GET' && url.pathname === '/api/movies') {
    if (!TMDB_API_KEY) return json(503, { error: 'Каталог фильмов временно недоступен: не настроен TMDB_API_KEY' });
    try {
      const page = Math.max(1, Math.min(20, Number(url.searchParams.get('page')) || 1));
      const q = String(url.searchParams.get('q') || '').trim().slice(0, 100);
      const endpoint = q ? 'search/movie' : 'movie/popular';
      const upstream = new URL('https://api.themoviedb.org/3/' + endpoint);
      upstream.searchParams.set('api_key', TMDB_API_KEY);
      upstream.searchParams.set('language', 'ru-RU');
      upstream.searchParams.set('page', String(page));
      if (q) upstream.searchParams.set('query', q);
      const response = await fetch(upstream, { signal: AbortSignal.timeout(10000) });
      if (!response.ok) return json(502, { error: 'TMDB временно не отвечает' });
      const data = await response.json();
      return json(200, { page: data.page, total_pages: data.total_pages, results: (data.results || []).map(x => ({
        id: x.id, title: x.title || x.original_title || '', overview: x.overview || '',
        poster: x.poster_path ? 'https://image.tmdb.org/t/p/w500' + x.poster_path : '',
        year: (x.release_date || '').slice(0, 4), rating: x.vote_average || 0
      })) });
    } catch { return json(502, { error: 'Не удалось загрузить фильмы. Попробуйте ещё раз.' }); }
  }
  if (req.method === 'GET' && url.pathname === '/api/anime') {
    try {
      const page = Math.max(1, Math.min(20, Number(url.searchParams.get('page')) || 1));
      const q = String(url.searchParams.get('q') || '').trim().slice(0, 100);
      const upstream = new URL(q ? 'https://api.tenrai.org/v1/anime' : 'https://api.tenrai.org/v1/top/anime');
      upstream.searchParams.set('page', String(page));
      upstream.searchParams.set('limit', '20');
      if (q) upstream.searchParams.set('q', q);
      const response = await fetch(upstream, { signal: AbortSignal.timeout(12000) });
      if (!response.ok) return json(502, { error: 'Каталог аниме временно не отвечает. Попробуйте позже.' });
      const data = await response.json();
      const animeItems = data.data || [];
      const localizedItems = new Array(animeItems.length);
      let animeIndex = 0;
      const localizeWorker = async () => {
        while (animeIndex < animeItems.length) {
          const index = animeIndex++;
          const x = animeItems[index];
          const localized = await russianAnimeMetadata(x);
          localizedItems[index] = {
            id: x.mal_id, title: localized.title || x.title || '', originalTitle: x.title || '',
            overview: localized.overview || x.synopsis || '',
            poster: x.images?.jpg?.large_image_url || x.images?.jpg?.image_url || '',
            year: x.year || (x.aired?.from || '').slice(0, 4), rating: x.score || 0,
            episodes: x.episodes || null, url: x.url || ''
          };
        }
      };
      await Promise.all(Array.from({ length: Math.min(3, animeItems.length) }, localizeWorker));
      return json(200, { page: data.pagination?.current_page || page, total_pages: data.pagination?.last_visible_page || 1,
        results: localizedItems });
    } catch (error) { console.error('Anime API error:', error); return json(502, { error: 'Не удалось загрузить аниме. Попробуйте ещё раз.', details: String(error?.message || error) }); }
  }
  const animeEpisodesMatch = req.method === 'GET' && url.pathname.match(/^\/api\/anime\/(\d+)\/episodes$/);
  if (animeEpisodesMatch) {
    try {
      const animeId = animeEpisodesMatch[1];
      const page = Math.max(1, Math.min(20000, Number(url.searchParams.get('page')) || 1));
      const upstream = new URL('https://api.jikan.moe/v4/anime/' + animeId + '/episodes');
      upstream.searchParams.set('page', String(page));
      const response = await fetch(upstream, { headers: { 'User-Agent': 'WatchTogether/1.0' }, signal: AbortSignal.timeout(12000) });
      if (!response.ok) return json(502, { error: response.status === 429 ? 'Сервис списка серий временно ограничил запросы. Подожди несколько секунд и попробуй снова.' : 'Не удалось загрузить список серий. Попробуйте позже.' });
      const data = await response.json();

      // Resolve the MyAnimeList ID to the separate Shikimori ID first.
      // These IDs are not interchangeable.
      let shikimoriEpisodes = [];
      try {
        const malUrl = new URL('https://api.jikan.moe/v4/anime/' + encodeURIComponent(animeId) + '/full');
        const malResponse = await fetch(malUrl, { signal: AbortSignal.timeout(8000) });
        if (malResponse.ok) {
          const malData = await malResponse.json();
          const animeInfo = malData?.data || {};
          const searchTerms = [...new Set([animeInfo.title_english, animeInfo.title, ...(animeInfo.title_synonyms || [])]
            .map(value => String(value || '').trim()).filter(Boolean))];
          for (const term of searchTerms) {
            const searchUrl = new URL('https://shikimori.one/api/animes');
            searchUrl.searchParams.set('search', term);
            searchUrl.searchParams.set('limit', '20');
            searchUrl.searchParams.set('locale', 'ru');
            const searchResponse = await fetch(searchUrl, {
              headers: { 'User-Agent': 'WatchTogether/1.0 (episode localization)' },
              signal: AbortSignal.timeout(8000)
            });
            if (!searchResponse.ok) continue;
            const matches = await searchResponse.json();
            const selected = (Array.isArray(matches) ? matches : []).find(item =>
              Number(item?.myanimelist_id || 0) === Number(animeId)
            );
            if (!selected?.id) continue;

            const shikiUrl = new URL('https://shikimori.one/api/animes/' + encodeURIComponent(selected.id) + '/episodes');
            shikiUrl.searchParams.set('limit', '100');
            const shikiResponse = await fetch(shikiUrl, {
              headers: { 'User-Agent': 'WatchTogether/1.0 (episode localization)' },
              signal: AbortSignal.timeout(8000)
            });
            if (shikiResponse.ok) {
              const shikiData = await shikiResponse.json();
              shikimoriEpisodes = Array.isArray(shikiData) ? shikiData : [];
            }
            if (shikimoriEpisodes.length) break;
          }
        }
      } catch (error) {
        console.warn('Shikimori episode lookup failed:', error?.message || error);
      }

      const russianEpisodeTitles = new Map(shikimoriEpisodes
        .filter(ep => ep && (ep.russian || ep.name))
        .map(ep => [Number(ep.episode || ep.number), String(ep.russian || ep.name).trim()])
        .filter(([number, title]) => number > 0 && title));
      return json(200, {
        page: data.pagination?.current_page || page,
        total_pages: data.pagination?.last_visible_page || 1,
        results: await Promise.all((data.data || []).map(async x => {
          const episodeNumber = Number(x.mal_id || x.episode || 0);
          const shikimoriTitle = russianEpisodeTitles.get(episodeNumber);
          return {
            id: x.mal_id,
            number: episodeNumber,
            title: shikimoriTitle || await translateAnimeText(x.title || x.title_japanese || ''),
            titleOriginal: x.title || '',
            titleJapanese: x.title_japanese || '',
            aired: x.aired || null,
            filler: !!x.filler,
            recap: !!x.recap,
            score: x.score || 0
          };
        }))
      });
    } catch (error) {
      console.error('Anime episodes API error:', error);
      return json(502, { error: 'Не удалось загрузить список серий.', details: String(error?.message || error) });
    }
  }
  res.writeHead(404); res.end('Not found');
});
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });

function safeText(value, max = 120) { return String(value || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max); }
function roomCode(value) { return safeText(value, 30).replace(/[^a-zA-Z0-9_-]/g, '') || 'main'; }
function send(ws, type, data) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type, data })); }
function broadcast(room, type, data, except = null) {
  for (const client of room.clients) if (client !== except) send(client, type, data);
}
function snapshot(room) {
  return { room: room.code, members: [...room.clients].filter(c => c.readyState === WebSocket.OPEN).map(c => ({ id: c.id, name: c.name })), media: room.media, playback: room.playback };
}
function getRoom(code) {
  let room = rooms.get(code);
  if (!room) {
    if (rooms.size >= MAX_ROOMS) return null;
    room = { code, clients: new Set(), media: null, playback: { time: 0, paused: true, updatedAt: Date.now() } };
    rooms.set(code, room);
  }
  return room;
}
function leave(ws) {
  const room = ws.room;
  if (!room) return;
  room.clients.delete(ws);
  broadcast(room, 'members', snapshot(room).members);
  if (!room.clients.size) rooms.delete(room.code);
  ws.room = null;
}
function verifyTelegramInitData(initData) {
  if (!BOT_TOKEN) return !REQUIRE_TELEGRAM_AUTH;
  if (!initData || typeof initData !== 'string' || initData.length > 4096) return false;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return false;
  params.delete('hash');
  const authDate = Number(params.get('auth_date') || 0);
  if (!authDate || Math.abs(Date.now() / 1000 - authDate) > 86400) return false;
  const dataCheckString = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const calculated = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  try { return crypto.timingSafeEqual(Buffer.from(calculated, 'hex'), Buffer.from(hash, 'hex')); } catch { return false; }
}
function telegramUserIdFromInitData(initData) {
  try {
    if (!BOT_TOKEN || !verifyTelegramInitData(initData)) return null;
    const raw = new URLSearchParams(initData).get('user');
    const user = raw ? JSON.parse(raw) : null;
    return Number.isSafeInteger(Number(user?.id)) && Number(user.id) > 0 ? Number(user.id) : null;
  } catch { return null; }
}
async function sendTelegramMessage(chatId, text, resumeData) {
  if (!BOT_TOKEN) throw new Error('На сервере Render не настроен BOT_TOKEN');
  const response = await fetch('https://api.telegram.org/bot' + BOT_TOKEN + '/sendMessage', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId, text, disable_web_page_preview: true,
      reply_markup: { inline_keyboard: [[{ text: '▶️ Продолжить просмотр', web_app: { url: 'https://zefovain.github.io/watch-together/?resume=' + Buffer.from(JSON.stringify(resumeData)).toString('base64url') } }]] }
    }),
    signal: AbortSignal.timeout(10000)
  });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(result.description || 'Telegram не принял сообщение');
  return result;
}

function validHttpsUrl(value) {
  try { const u = new URL(value); return u.protocol === 'https:' && u.href.length <= 2048; } catch { return false; }
}
function parseYouTube(value) {
  try {
    const u = new URL(value);
    let id = '';
    if (u.hostname === 'youtu.be') id = u.pathname.slice(1);
    else if (/(^|\.)youtube\.com$/.test(u.hostname)) id = u.searchParams.get('v') || (u.pathname.match(/\/(?:embed|shorts|live)\/([\w-]{11})/) || [])[1] || '';
    return /^[\w-]{11}$/.test(id) ? id : null;
  } catch { return null; }
}
function mediaFrom(input) {
  if (!input || typeof input !== 'object') return null;
  if (input.kind === 'youtube') {
    const id = safeText(input.id, 20);
    return /^[\w-]{11}$/.test(id) ? { kind: 'youtube', id, title: safeText(input.title, 100) } : null;
  }
  if (input.kind === 'kodik') {
    const url = safeText(input.url, 2048);
    try {
      const u = new URL(url);
      const parts = u.pathname.split('/').filter(Boolean);
      if (u.protocol !== 'https:' || u.hostname !== 'kodikplayer.com' || parts.length !== 4 || !['serial', 'seria'].includes(parts[0]) || !/^[\w-]+$/.test(parts[1]) || !/^[\w-]+$/.test(parts[2]) || parts[3] !== '720p') return null;
      return { kind: 'kodik', url: u.href, title: safeText(input.title, 100) };
    } catch { return null; }
  }
  if (input.kind === 'direct') {
    const url = safeText(input.url, 2048);
    if (!validHttpsUrl(url)) return null;
    let parsed;
    try { parsed = new URL(url); } catch { return null; }
    const kodikProxy = parsed.hostname === 'watchtogether-0hhl.onrender.com' && parsed.pathname === '/api/kodik/proxy';
    if (!kodikProxy && !/\.(mp4|webm|m3u8|mov|m4v|ogv)(\?|#|$)/i.test(url)) return null;
    return { kind: 'direct', url, title: safeText(input.title, 100) };
  }
  return null;
}

server.on('upgrade', (req, socket, head) => {
  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.length && origin && !ALLOWED_ORIGINS.includes(origin)) { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); return socket.destroy(); }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
});

wss.on('connection', ws => {
  ws.id = crypto.randomBytes(8).toString('hex');
  ws.name = 'Гость';
  ws.telegramUserId = null;
  ws.lastMessageAt = 0;
  ws.on('message', async raw => {
    if (raw.length > 12 * 1024) return;
    let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
    const now = Date.now();
    if (now - ws.lastMessageAt < 25 && msg.type !== 'ping') return;
    ws.lastMessageAt = now;
    const d = msg.data || {};

    if (msg.type === 'join') {
      if (REQUIRE_TELEGRAM_AUTH && !verifyTelegramInitData(d.initData)) return send(ws, 'error', { message: 'Не удалось проверить Telegram. Открой приложение через своего бота.' });
      if (BOT_TOKEN && d.initData && !verifyTelegramInitData(d.initData)) return send(ws, 'error', { message: 'Проверка Telegram не пройдена. Перезапусти Mini App.' });
      leave(ws);
      const code = roomCode(d.room);
      const room = getRoom(code);
      if (!room) return send(ws, 'error', { message: 'Сейчас слишком много активных комнат. Попробуйте позже.' });
      if (room.clients.size >= MAX_USERS_PER_ROOM) return send(ws, 'error', { message: 'В комнате достигнут лимит участников.' });
      ws.room = room; ws.name = safeText(d.name, 20) || 'Гость'; ws.telegramUserId = telegramUserIdFromInitData(d.initData); room.clients.add(ws);
      send(ws, 'joined', { ...snapshot(room), clientId: ws.id });
      broadcast(room, 'members', snapshot(room).members);
      broadcast(room, 'system', { text: `${ws.name} присоединился(ась)` }, ws);
      return;
    }
    const room = ws.room;
    if (!room) return;
    if (msg.type === 'set-media') {
      const media = mediaFrom(d.media);
      if (!media) return send(ws, 'error', { message: 'Неподдерживаемая ссылка. Используйте YouTube или прямую HTTPS-ссылку на видеофайл.' });
      room.media = media; room.playback = { time: Math.max(0, Math.min(Number(d.playback?.time) || 0, 60 * 60 * 24)), paused: true, updatedAt: Date.now() };
      broadcast(room, 'media', { media, by: ws.name }, ws);
      broadcast(room, 'playback', room.playback);
    } else if (msg.type === 'playback') {
      const time = Math.max(0, Math.min(Number(d.time) || 0, 60 * 60 * 24));
      room.playback = { time, paused: !!d.paused, updatedAt: Date.now() };
      broadcast(room, 'playback', room.playback, ws);
    } else if (msg.type === 'finish-watch') {
      if (!ws.telegramUserId) return send(ws, 'finish-result', { ok: false, message: 'Открой Mini App через Telegram-бота. Для отправки также нужен BOT_TOKEN на Render.' });
      const title = safeText(d.title || room.media?.title || 'Просмотр', 180);
      const time = Math.max(0, Math.min(Number(d.time) || 0, 60 * 60 * 24));
      const seconds = Math.floor(time);
      const hh = Math.floor(seconds / 3600);
      const mm = Math.floor((seconds % 3600) / 60);
      const ss = seconds % 60;
      const timestamp = hh ? [hh, String(mm).padStart(2, '0'), String(ss).padStart(2, '0')].join(':') : String(mm).padStart(2, '0') + ':' + String(ss).padStart(2, '0');
      const messageText = '📺 Последний просмотр в WatchTogether\n\n' + title + '\nОстановились на: ' + timestamp + '\nКомната: ' + room.code;
      try {
        const resumeMedia = room.media ? JSON.parse(JSON.stringify(room.media)) : null;
        if (!resumeMedia) throw new Error('В комнате нет сохранённого источника видео');
        await sendTelegramMessage(ws.telegramUserId, messageText, { media: resumeMedia, time, title, paused: true });
        send(ws, 'finish-result', { ok: true });
        broadcast(room, 'system', { text: ws.name + ' завершил(а) просмотр и отправил(а) итог в Telegram' });
      } catch (error) {
        console.error('Telegram finish-watch error:', error?.message || error);
        send(ws, 'finish-result', { ok: false, message: error?.message || 'Не удалось отправить сообщение. Сначала открой бота в Telegram.' });
      }
    } else if (msg.type === 'chat') {
      const text = safeText(d.text, 500);
      if (text) broadcast(room, 'chat', { id: ws.id, name: ws.name, text, at: now });
    } else if (msg.type === 'cue') {
      if (d.action === 'pause' || d.action === 'countdown') broadcast(room, 'cue', { action: d.action, by: ws.name });
    } else if (msg.type === 'request-state') {
      send(ws, 'state', snapshot(room));
    } else if (msg.type === 'ping') send(ws, 'pong', { at: now });
  });
  ws.on('close', () => leave(ws));
  ws.on('error', () => leave(ws));
});

server.listen(PORT, '0.0.0.0', () => console.log(`WatchTogether server listening on ${PORT}`));
