// 每日自动更新 + 校验直播源
// 1) 抓 iptv-org 的中国/中文清单
// 2) 合并去重、按 央视→卫视→新闻→其他 分组排序
// 3) 逐个 HTTP 校验，剔除失效地址
// 4) 产出 live.m3u、channels.json（校验统计）、index.html（频道库页面）
import { writeFileSync } from 'node:fs'

const SOURCES = [
  'https://iptv-org.github.io/iptv/countries/cn.m3u',
  'https://iptv-org.github.io/iptv/languages/zho.m3u'
]

const TIMEOUT_MS = 8000
const CONCURRENCY = 16
const MIN_KEEP_RATIO = 0.25   // 若校验后剩余不足 25%，视为源站异常，不覆盖旧清单

async function fetchText(url) {
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), 20000)
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'user-agent': 'tv-source-updater/1.0' } })
    if (!res.ok) throw new Error(url + ' -> HTTP ' + res.status)
    return await res.text()
  } finally {
    clearTimeout(t)
  }
}

function parseM3U(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  const out = []
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXTINF')) continue
    const info = lines[i]
    const url = (lines[i + 1] || '').trim()
    if (!/^https?:\/\//.test(url)) continue
    const name = (info.split(',').slice(1).join(',') || '').trim() || '未命名'
    const group = (info.match(/group-title="([^"]*)"/) || [, ''])[1] || ''
    const logo = (info.match(/tvg-logo="([^"]*)"/) || [, ''])[1]
    out.push({ name, group, url, logo })
  }
  return out
}

// 分组归一：央视 / 卫视 / 省级 / 新闻 / 其他
// iptv-org 的频道名是英文，用中英对照识别省级台
const PROVINCES = ['北京','上海','天津','重庆','河北','山西','辽宁','吉林','黑龙江','江苏','浙江','安徽','福建','江西','山东','河南','湖北','湖南','广东','广西','海南','四川','贵州','云南','陕西','甘肃','青海','宁夏','新疆','西藏','内蒙古','香港','澳门','台湾',
  'Beijing','Shanghai','Tianjin','Chongqing','Hebei','Shanxi','Liaoning','Jilin','Heilongjiang','Jiangsu','Zhejiang','Anhui','Fujian','Jiangxi','Shandong','Henan','Hubei','Hunan','Guangdong','Guangxi','Hainan','Sichuan','Guizhou','Yunnan','Shaanxi','Gansu','Qinghai','Ningxia','Xinjiang','Tibet','Xizang','Mongolia','Hong Kong','Macau','Taiwan']
function bucket(ch) {
  const s = (ch.name + ' ' + ch.group).toUpperCase()
  if (/CCTV|CGTN|央视/.test(s)) return '央视'
  if (/卫视|SATELLITE TV/.test(s)) return '卫视'
  if (/新闻|NEWS|资讯/.test(s)) return '新闻'
  if (PROVINCES.some(p => ch.name.includes(p))) return '省级'
  return '其他'
}

// 保守判定：只有「明确不存在」才剔除；超时/403/5xx/DNS 异常一律保留。
// 原因：很多国内直播源对境外 IP 或非常规 UA 返回 403 或直接超时，
// 若按“非 2xx 即删”处理，会把大量其实可用的源误杀（实测从 225 降到 86）。
async function check(url) {
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      redirect: 'follow',
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'range': 'bytes=0-2047'
      }
    })
    const status = res.status
    if (status === 404 || status === 410) return { ok: false, status, reason: 'gone' }
    return { ok: true, status, reason: status >= 200 && status < 400 ? 'ok' : 'unverified' }
  } catch (e) {
    const msg = String(e.name || e.message)
    if (/ENOTFOUND|ENODOMAIN|getaddrinfo/i.test(msg)) return { ok: false, status: 0, reason: 'dns' }
    return { ok: true, status: 0, reason: 'timeout' }   // 超时视为未知，保留
  } finally {
    clearTimeout(t)
  }
}

async function validateAll(channels) {
  const results = new Array(channels.length)
  let idx = 0
  const workers = Array.from({ length: CONCURRENCY }, async () => {
    while (idx < channels.length) {
      const i = idx++
      results[i] = await check(channels[i].url)
    }
  })
  await Promise.all(workers)
  return results
}

const esc = s => String(s).replace(/[&<>"]/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[m]))

function buildIndex(channels, stats) {
  const order = ['央视', '卫视', '省级', '新闻', '其他']
  const groups = order.filter(g => channels.some(c => c.group === g))
  const cards = groups.map(g => {
    const items = channels.filter(c => c.group === g)
    const rows = items.map((c, i) => `
      <tr data-name="${esc(c.name.toLowerCase())}" data-url="${esc(c.url)}">
        <td class="idx">${i + 1}</td><td class="nm">${esc(c.name)}</td>
        <td class="ac"><button class="play">试播</button><button class="copy">复制</button></td>
      </tr>`).join('')
    return `<section class="grp"><h2>${esc(g)} <span class="cnt">${items.length}</span></h2><table><tbody>${rows}</tbody></table></section>`
  }).join('\n')

  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow,noarchive">
<title>电视库 · 直播源</title><style>
:root{color-scheme:dark}*{box-sizing:border-box}
body{margin:0;font:15px/1.5 -apple-system,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;background:#0b1020;color:#e7ecff}
header{position:sticky;top:0;background:rgba(11,16,32,.92);backdrop-filter:blur(8px);border-bottom:1px solid #1d2748;padding:18px 22px;z-index:5}
h1{margin:0 0 4px;font-size:20px;font-weight:600}.sub{color:#8fa0c8;font-size:13px}
.tools{display:flex;gap:10px;margin-top:12px;flex-wrap:wrap}
input{flex:1;min-width:200px;background:#141b34;border:1px solid #25305a;color:#e7ecff;border-radius:8px;padding:9px 12px;font-size:14px}
main{padding:18px 22px 60px;max-width:1100px;margin:0 auto}.grp{margin:22px 0}
h2{font-size:15px;color:#9fb2dd;font-weight:600;margin:0 0 8px;display:flex;gap:8px;align-items:center}
.cnt{background:#1b2444;color:#8fa0c8;border-radius:99px;padding:1px 8px;font-size:12px}
table{width:100%;border-collapse:collapse;background:#101733;border:1px solid #1c2545;border-radius:10px;overflow:hidden}
td{padding:8px 12px;border-bottom:1px solid #171f3c;font-size:14px}tr:last-child td{border-bottom:none}
.idx{color:#5c6b96;width:44px}.ac{text-align:right;white-space:nowrap}
button{background:#1d2748;border:1px solid #2b3763;color:#cfd9ff;border-radius:7px;padding:5px 10px;font-size:12px;cursor:pointer;margin-left:6px}
.hide{display:none!important}#player{position:fixed;inset:auto 0 0 0;background:#05070f;border-top:1px solid #1d2748;padding:10px;display:none}
#player.on{display:block}video{width:100%;max-height:52vh;background:#000;border-radius:8px}
footer{color:#5c6b96;font-size:12px;text-align:center;padding:24px}
</style></head><body>
<header><h1>电视库 · 直播源</h1>
<div class="sub">${channels.length} 个频道 / ${groups.length} 个分组 · 校验于 ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC · 保留率 ${stats.keep}%</div>
<div class="tools"><input id="q" placeholder="搜索频道名…（例如 CCTV / 卫视）" autocomplete="off"></div></header>
<main>${cards}</main><footer>自动更新：GitHub Actions 每日校验并重建</footer>
<div id="player"><p id="ptitle"><span></span><button onclick="closeP()">关闭</button></p><video id="v" controls playsinline></video></div>
<script>
const v=document.getElementById('v'),P=document.getElementById('player');
document.getElementById('q').addEventListener('input',e=>{const k=e.target.value.trim().toLowerCase();
document.querySelectorAll('.grp').forEach(g=>{let n=0;g.querySelectorAll('tr').forEach(tr=>{const hit=!k||tr.dataset.name.includes(k);tr.classList.toggle('hide',!hit);if(hit)n++;});g.classList.toggle('hide',n===0);});});
document.addEventListener('click',async e=>{const tr=e.target.closest('tr');if(!tr)return;
if(e.target.classList.contains('copy')){try{await navigator.clipboard.writeText(tr.dataset.url);e.target.textContent='已复制';setTimeout(()=>e.target.textContent='复制',1200);}catch{}return;}
if(e.target.classList.contains('play')){P.classList.add('on');document.querySelector('#ptitle span').textContent=tr.querySelector('.nm').textContent;v.src=tr.dataset.url;v.play().catch(()=>{});}});
function closeP(){P.classList.remove('on');v.pause();v.removeAttribute('src');v.load();}
</script></body></html>`
}

const t0 = Date.now()
const texts = await Promise.all(SOURCES.map(fetchText))
const raw = texts.flatMap(parseM3U)
console.log('抓取到条目:', raw.length)

const seen = new Set()
const dedup = []
for (const ch of raw) {
  const key = ch.name.toLowerCase() + '|' + ch.url
  const key2 = ch.name.toLowerCase() + '|' + ch.url.replace(/^https?:\/\//, '').split('/')[0]
  if (seen.has(key) || seen.has(key2)) continue
  seen.add(key); seen.add(key2)
  dedup.push({ ...ch, group: bucket(ch) })
}
console.log('去重后:', dedup.length)

const results = await validateAll(dedup)
const alive = []
const dead = []
dedup.forEach((ch, i) => {
  const r = results[i]
  if (r.ok) alive.push(ch)
  else dead.push({ name: ch.name, url: ch.url, status: r.status })
})
const keep = dedup.length ? Math.round((alive.length / dedup.length) * 100) : 0
console.log(`校验: 可用 ${alive.length} / 失效 ${dead.length} (保留率 ${keep}%)`)

if (alive.length < dedup.length * MIN_KEEP_RATIO) {
  console.error('保留率过低，疑似上游异常，本次不改写文件')
  process.exit(0)
}

const order = ['央视', '卫视', '省级', '新闻', '其他']
alive.sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group) || a.name.localeCompare(b.name, 'zh'))
const byGroup = {}
for (const ch of alive) byGroup[ch.group] = (byGroup[ch.group] || 0) + 1

const m3u = '#EXTM3U\n' + alive.map(ch =>
  `#EXTINF:-1${ch.logo ? ` tvg-logo="${ch.logo}"` : ''} group-title="${ch.group}",${ch.name}\n${ch.url}`
).join('\n') + '\n'

writeFileSync('live.m3u', m3u)
writeFileSync('channels.json', JSON.stringify({
  updatedAt: new Date().toISOString(),
  sources: SOURCES,
  fetched: raw.length,
  deduped: dedup.length,
  alive: alive.length,
  dead: dead.length,
  keepRate: keep,
  byGroup,
  deadSample: dead.slice(0, 40)
}, null, 2) + '\n')
writeFileSync('index.html', buildIndex(alive, { keep }))

console.log(`完成，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s | 频道 ${alive.length} | 分组`, byGroup)
