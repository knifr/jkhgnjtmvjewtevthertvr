import express from 'express';
import fs from 'fs';
import { compile } from 'mathjs';
const { TELEGRAM_TOKEN, ADMIN_PASSWORD, RENDER_EXTERNAL_URL, PORT = 3000 } = process.env;
const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static('public'));

// ---- состояние (им управляет админка) ----
const FILE = 'state.json';
const def = { features: { answer: true, search: true, solve: true, notes: true, translate: true, html: true, telegram: true }, pausedUntil: 0, off: false, stats: { web: 0, tg: 0 } };
let S = def;
try { S = { ...def, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; S.features = { ...def.features, ...S.features }; } catch {}
const save = () => { try { fs.writeFileSync(FILE, JSON.stringify(S)); } catch {} };
const isDown = () => S.off || Date.now() < S.pausedUntil;

// ---- инструменты (без нейросетей, только бесплатные открытые источники) ----
const UA = { 'user-agent': 'Mozilla/5.0 CloupBot/2.0' };
const J = async u => (await fetch(u, { headers: UA })).json();
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const strip = s => s.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#x27;/g, "'").trim();

async function wiki(q, lang = 'ru') {
  const s = await J(`https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&format=json&srlimit=1`);
  const t = s.query?.search?.[0]?.title; if (!t) return null;
  const p = await J(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(t)}`);
  return p.extract ? { title: p.title, text: p.extract, url: p.content_urls?.desktop?.page || '' } : null;
}
async function wikiFull(q, lang = 'ru') {
  const j = await J(`https://${lang}.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(q)}&gsrlimit=1&prop=extracts&explaintext=1&format=json`);
  const p = Object.values(j.query?.pages || {})[0];
  return p?.extract ? { title: p.title, text: p.extract, url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(p.title.replace(/ /g, '_'))}` } : null;
}
async function web(q) {
  const h = await (await fetch('https://html.duckduckgo.com/html/?q=' + encodeURIComponent(q), { headers: UA })).text();
  const re = /class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
  const out = []; let m;
  while ((m = re.exec(h)) && out.length < 5) {
    let u = m[1]; const d = u.match(/uddg=([^&]+)/); if (d) u = decodeURIComponent(d[1]);
    out.push(`• ${strip(m[2])}\n  ${strip(m[3]).slice(0, 160)}\n  ${u}`);
  }
  return out.join('\n\n');
}
async function answer(q) {
  const t = q.replace(/^(что такое|кто такой|кто такая|что значит|расскажи про|расскажи о)\s+/i, '').replace(/\?+$/, '').trim();
  const w = (await wiki(t)) || (await wiki(t, 'en'));
  if (w) return `${w.title}\n${w.text}\n${w.url}`;
  return (await web(q)) || 'Не нашёл ответ. Попробуй переформулировать.';
}

// конспект: выбираем самые «весомые» предложения по частоте слов
function summarize(text, n = 7) {
  text = text.replace(/=+\s*[^=\n]+\s*=+/g, ' ').replace(/\s+/g, ' ');
  const sents = text.match(/[^.!?]+[.!?]/g) || [text];
  const W = s => s.toLowerCase().match(/[a-zа-яё]{4,}/g) || [];
  const freq = {}; W(text).forEach(w => (freq[w] = (freq[w] || 0) + 1));
  return sents.map((s, i) => ({ s: s.trim(), i, v: W(s).reduce((a, w) => a + freq[w], 0) / Math.sqrt(s.length) }))
    .sort((a, b) => b.v - a.v).slice(0, n).sort((a, b) => a.i - b.i).map(x => '• ' + x.s).join('\n');
}
async function notes(q) {
  if (q.length > 400) return 'Конспект:\n' + summarize(q);
  const f = (await wikiFull(q)) || (await wikiFull(q, 'en'));
  if (!f) return 'Не нашёл тему. Вставь сам текст (от 400 символов), и я сделаю из него конспект.';
  return `Конспект: ${f.title}\n${summarize(f.text.slice(0, 9000))}\n${f.url}`;
}

const LG = { английск: 'en', русск: 'ru', немецк: 'de', французск: 'fr', испанск: 'es', польск: 'pl', украинск: 'uk', итальянск: 'it' };
async function translate(q) {
  let to = null;
  const m = q.match(/^на\s+(\S+?)[:,\s]+([\s\S]+)/i);
  if (m) { const k = Object.keys(LG).find(k => m[1].toLowerCase().startsWith(k)); if (k) { to = LG[k]; q = m[2]; } }
  const from = /[а-яё]/i.test(q) ? 'ru' : 'en';
  if (!to || to === from) to = from === 'ru' ? 'en' : 'ru';
  const j = await J(`https://api.mymemory.translated.net/get?q=${encodeURIComponent(q.slice(0, 450))}&langpair=${from}|${to}`);
  return j.responseData?.translatedText ? `${from} → ${to}\n${j.responseData.translatedText}` : 'Не получилось перевести. Для другого языка напиши так: на немецкий: текст';
}

// задачи: выражения считаем, уравнения решаем перебором корней на [-1000; 1000]
function solve(q) {
  const s = q.replace(/,/g, '.').replace(/×/g, '*').replace(/÷/g, '/').trim();
  const hint = 'Не смог разобрать. Примеры: (5+3)*4 или 2x+3=7 или x^2-5x+6=0';
  try {
    const v = (s.match(/\b[a-df-hj-z]\b/i) || [])[0];
    if (!s.includes('=') && !v) { const r = compile(s).evaluate(); return String(typeof r === 'number' ? +r.toFixed(10) : r); }
    const [l, r] = s.split('=');
    const f = compile(`(${l})-(${r || 0})`), name = v || 'x';
    const g = x => f.evaluate({ [name]: x });
    const roots = new Set();
    let px = -1000, prev = g(px);
    for (let x = -999.95; x <= 1000; x += 0.05) {
      const y = g(x);
      if (prev === 0) roots.add(+px.toFixed(6));
      else if (prev * y < 0) { let a = px, b = x; for (let i = 0; i < 60; i++) { const m = (a + b) / 2; g(a) * g(m) <= 0 ? (b = m) : (a = m); } roots.add(+((a + b) / 2).toFixed(6)); }
      prev = y; px = x;
    }
    return roots.size ? `${name} = ${[...roots].join(', ')}` : 'Корней на отрезке от -1000 до 1000 нет (комплексные корни я не ищу).';
  } catch { return hint; }
}

// сборщик HTML по описанию
const COL = { красн: '#e5383b', син: '#3a86ff', зелен: '#2dc653', фиолет: '#8338ec', оранж: '#fb8500', розов: '#ff4d9d', жёлт: '#ffd60a', желт: '#ffd60a' };
function buildHtml(q) {
  const l = q.toLowerCase();
  const dark = !/светл|бел/.test(l);
  const ac = Object.entries(COL).find(([k]) => l.includes(k))?.[1] || (dark ? '#ffffff' : '#000000');
  const title = esc((q.match(/[«"“](.+?)[»"”]/) || [])[1] || (q.match(/(?:про|для|название)\s+(.+)$/i) || [])[1] || 'Моя страница');
  const page = (body, css = '') => `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>
:root{--bg:${dark ? '#000' : '#fff'};--fg:${dark ? '#fff' : '#000'};--ac:${ac};--ln:${dark ? '#333' : '#ddd'}}
*{box-sizing:border-box}body{margin:0;font:16px/1.6 system-ui,sans-serif;background:var(--bg);color:var(--fg)}
.w{max-width:900px;margin:0 auto;padding:48px 20px}h1{font-size:clamp(2rem,6vw,3.5rem);line-height:1.1;margin:0 0 12px}
.b{display:inline-block;background:var(--ac);color:${dark ? '#000' : '#fff'};border:0;border-radius:99px;padding:12px 26px;font:inherit;cursor:pointer;text-decoration:none}
.c{border:1px solid var(--ln);border-radius:16px;padding:20px}.g3{display:grid;gap:16px;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));margin:32px 0}
input{width:100%;padding:12px 16px;margin:6px 0;border-radius:12px;border:1px solid var(--ln);background:transparent;color:var(--fg);font:inherit}
table{width:100%;border-collapse:collapse}td,th{padding:10px;border-bottom:1px solid var(--ln);text-align:left}${css}
</style></head><body>
${body}
</body></html>`;
  if (/калькулятор/.test(l)) return page(`<div class="w" style="max-width:320px"><h1 style="font-size:2rem">${title}</h1><input id="d" readonly value="0"><div class="g"></div></div>
<script>const d=document.getElementById('d'),g=document.querySelector('.g');
'7 8 9 / 4 5 6 * 1 2 3 - 0 . = + C'.split(' ').forEach(k=>{const b=document.createElement('button');b.textContent=k;b.className='b';b.onclick=()=>{if(k=='C')d.value='0';else if(k=='='){try{d.value=Function('return '+d.value)()}catch{d.value='Ошибка'}}else d.value=d.value=='0'?k:d.value+k};g.appendChild(b)})</script>`, '.g{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-top:12px}.g .b{border-radius:12px;padding:14px 0}');
  if (/форм|вход|регистрац/.test(l)) return page(`<div class="w" style="max-width:420px"><h1>${title}</h1><form onsubmit="event.preventDefault();alert('Отправлено')"><input placeholder="Имя"><input type="email" placeholder="Почта"><input type="password" placeholder="Пароль"><p><button class="b" style="width:100%">Отправить</button></p></form></div>`);
  if (/визитк|портфолио|профиль|карточк/.test(l)) return page(`<div class="w" style="max-width:380px;text-align:center"><div class="c"><div style="width:96px;height:96px;border-radius:50%;border:4px solid var(--ac);margin:0 auto 16px"></div><h1 style="font-size:2rem">${title}</h1><p>Коротко о себе.</p><a class="b" href="#">Связаться</a></div></div>`);
  if (/таблиц/.test(l)) return page(`<div class="w"><h1>${title}</h1><table><tr><th>Название</th><th>Количество</th><th>Цена</th></tr><tr><td>Пункт 1</td><td>2</td><td>100</td></tr><tr><td>Пункт 2</td><td>5</td><td>250</td></tr><tr><td>Пункт 3</td><td>1</td><td>40</td></tr></table></div>`);
  return page(`<div class="w"><h1>${title}</h1><p>Коротко о том, что вы получите. Замените этот текст на своё описание.</p><a class="b" href="#start">Начать</a>
<div class="g3"><div class="c"><h3>Быстро</h3><p>Описание первого преимущества.</p></div><div class="c"><h3>Просто</h3><p>Описание второго преимущества.</p></div><div class="c"><h3>Надёжно</h3><p>Описание третьего преимущества.</p></div></div>
<p id="start" style="opacity:.6">© ${title}</p></div>`);
}

// ---- маршрутизация: пишешь как есть, Cloup сам понимает, что делать ----
function route(mode, t) {
  if (mode === 'auto') {
    const R = [[/^(реши|решить|посчитай|вычисли)\s*/i, 'solve'], [/^конспект\w*\s*/i, 'notes'], [/^(переведи|перевод|translate)\s*/i, 'translate'], [/^(html|собери|сделай (сайт|страницу|форму|лендинг|калькулятор|визитку|таблицу))/i, 'html'], [/^(найди|поиск|загугли)\s*/i, 'search']];
    for (const [re, m] of R) if (re.test(t)) return { mode: m, text: m === 'html' ? t : t.replace(re, '') };
    if (/\d/.test(t) && /[+\-*/^=]/.test(t) && /^[\d\s+\-*/^().,=xy]+$/i.test(t)) return { mode: 'solve', text: t };
    return { mode: 'answer', text: t };
  }
  return { mode, text: t.replace(/^(реши|решить|посчитай|вычисли|конспект\w*|переведи|перевод|translate|найди|поиск)\s*/i, '') };
}
async function run(mode, text) {
  if (isDown()) return { reply: 'Cloup сейчас отдыхает. Загляни позже.' };
  const r = route(mode, String(text).slice(0, 8000));
  if (!S.features[r.mode]) return { reply: 'Этот режим сейчас выключен.' };
  try {
    if (r.mode === 'html') return { html: buildHtml(r.text) };
    const fn = { solve, notes, translate, answer, search: async q => (await web(q)) || 'Ничего не нашёл.' }[r.mode];
    return { reply: await fn(r.text) };
  } catch (e) { return { reply: 'Ошибка: ' + e.message }; }
}

// ---- сайт ----
app.post('/api/chat', async (req, res) => {
  S.stats.web++; save();
  res.json(await run(req.body.mode || 'auto', req.body.message || ''));
});

// ---- админка ----
const auth = (req, res, next) => ADMIN_PASSWORD && req.get('x-admin') === ADMIN_PASSWORD ? next() : res.status(401).json({ error: 'no' });
app.get('/api/admin/state', auth, (_, res) => res.json(S));
app.post('/api/admin/state', auth, (req, res) => {
  const { features, off, pauseMinutes } = req.body;
  if (features) S.features = { ...S.features, ...features };
  if (typeof off === 'boolean') S.off = off;
  if (pauseMinutes !== undefined) S.pausedUntil = pauseMinutes ? Date.now() + pauseMinutes * 60000 : 0;
  save(); res.json(S);
});

// ---- Telegram (webhook) ----
const tg = (m, b) => fetch(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/${m}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
if (TELEGRAM_TOKEN) {
  const path = '/tg/' + TELEGRAM_TOKEN;
  app.post(path, async (req, res) => {
    res.sendStatus(200);
    const m = req.body.message; if (!m?.text) return;
    const id = m.chat.id;
    if (m.text.startsWith('/start')) return tg('sendMessage', { chat_id: id, text: 'Я Cloup. Просто пиши: вопрос, «реши 2x+3=7», «конспект тема», «переведи текст», «собери сайт про кофе» или «найди что-то».' });
    if (isDown() || !S.features.telegram) return tg('sendMessage', { chat_id: id, text: 'Cloup сейчас отдыхает.' });
    const cm = m.text.match(/^\/(solve|notes|tr|html|search)(?:@\w+)?\s+([\s\S]+)/);
    const out = await run(cm ? ({ tr: 'translate' }[cm[1]] || cm[1]) : 'auto', cm ? cm[2] : m.text);
    S.stats.tg++; save();
    if (out.html) {
      const fd = new FormData(); fd.append('chat_id', String(id));
      fd.append('document', new Blob([out.html], { type: 'text/html' }), 'index.html');
      return fetch(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendDocument`, { method: 'POST', body: fd });
    }
    tg('sendMessage', { chat_id: id, text: out.reply.slice(0, 4000), disable_web_page_preview: true });
  });
  if (RENDER_EXTERNAL_URL) tg('setWebhook', { url: RENDER_EXTERNAL_URL + path });
}
app.listen(PORT, () => console.log('Cloup on', PORT));
