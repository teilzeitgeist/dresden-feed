// Holt Events und News aus Dresdner Quellen und schreibt die statische Seite docs/index.html.
// Aufruf: node build.mjs   (Node 18+, keine Abhängigkeiten)
import { writeFile, readFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DAYS_AHEAD = 14;
// Konzerte kommen über Rauze und Sachsenpunk; Lesungen und Vorträge sind nicht gewünscht.
const SKIP_CATEGORIES = {
  Kulturkalender: ['Musik', 'Lesung / Vortrag / Gespräch'],
  Rauze: ['Diskussion / Vortrag', 'Literatur'],
};
const NEWS_MAX_AGE_DAYS = 10;
const UA = 'Mozilla/5.0 (personal feed reader)';

const NEWS_FEEDS = [
  { source: 'Neustadt-Geflüster', url: 'https://www.neustadt-ticker.de/feed' },
  { source: 'Pieschen Aktuell', url: 'https://pieschen-aktuell.de/feed/' },
  { source: 'So lebt Dresden', url: 'https://so-lebt-dresden.de/feed/' },
];

// ---------- Helfer ----------

async function get(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
  return res.text();
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', ndash: '–', mdash: '—', raquo: '»', laquo: '«',
  auml: 'ä', ouml: 'ö', uuml: 'ü', szlig: 'ß', bdquo: '„', ldquo: '“' };
function decode(s = '') {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([AOU])uml;/g, (_, c) => (c + '\u0308').normalize())
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);
}
const text = (html = '') => decode(decode(html).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const tag = (xml, name) => (xml.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`)) || [])[1] ?? '';
const pad = (n) => String(n).padStart(2, '0');
const isoDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

const today = new Date();
today.setHours(0, 0, 0, 0);
const lastDay = new Date(today);
lastDay.setDate(lastDay.getDate() + DAYS_AHEAD - 1);

// Angaben ohne Jahr: liegt der Monat deutlich zurück, ist das nächste Jahr gemeint.
function withYear(day, month) {
  let y = today.getFullYear();
  if (month < today.getMonth() + 1 - 1) y++;
  return `${y}-${pad(month)}-${pad(day)}`;
}
const inRange = (iso) => iso >= isoDate(today) && iso <= isoDate(lastDay);

// ---------- Events ----------

async function sachsenpunk() {
  const html = await get('https://sachsenpunk.de/dates/');
  const body = html.slice(html.indexOf('class="entry-content'));
  const events = [];
  let date = null;
  for (const [, p] of body.matchAll(/<p>([\s\S]*?)<\/p>/g)) {
    const d = p.match(/^\s*(\d{2})\.(\d{2})\.\s*\(/);
    if (d) { date = withYear(+d[1], +d[2]); continue; }
    if (!date || !p.includes('<strong>')) continue;
    for (const line of p.split(/<br\s*\/?>/)) {
      const parts = text(line).split(' – ');
      if (parts.length < 3) continue;
      const [city, venue, ...rest] = parts;
      const time = rest.find((r) => /^\d{1,2}(:\d{2})? Uhr!?$/.test(r));
      const title = rest.filter((r) => r !== time).join(' – ');
      events.push({
        source: 'Sachsenpunk', date, time: time ? time.replace(/ Uhr!?/, '').replace(/^(\d+)$/, '$1:00') : '',
        title, venue, city, category: 'Punk/HC', url: 'https://sachsenpunk.de/dates/',
      });
    }
  }
  return events;
}

const EN_MONTHS = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };
async function rauze() {
  const xml = await get('https://www.rauze.de/termine.rss');
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(([, it]) => {
    const desc = decode(tag(it, 'description'));
    const m = desc.match(/Begin:\s*(\d{2}) (\w{3}) (\d{2}:\d{2})/);
    if (!m) return null;
    const rawTitle = decode(tag(it, 'title'));
    const [, kind, title] = rawTitle.match(/^([^:]+):\s*(.*)$/) || [, '', rawTitle];
    return {
      source: 'Rauze', date: withYear(+m[1], EN_MONTHS[m[2]]), time: m[3],
      title, venue: text((desc.match(/Ort:\s*([^<\n]*)/) || [])[1]), city: 'Dresden',
      category: kind, teaser: text((desc.match(/<div>([\s\S]*?)<\/div>/) || [])[1]),
      url: decode(tag(it, 'link')),
    };
  }).filter(Boolean);
}

async function kulturkalender() {
  const events = [];
  for (let i = 0; i < DAYS_AHEAD; i++) {
    const d = new Date(today);
    d.setDate(d.getDate() + i);
    const html = await get(`https://www.kulturkalender-dresden.de/heute/${isoDate(d)}`);
    for (const section of html.split('class="component-event').slice(1)) {
      const c = section.slice(0, section.indexOf('</section>'));
      // Nur Termine mit Uhrzeit; Dauerausstellungen und Zeiträume fallen raus.
      const t = c.match(/<time datetime="(\d{4}-\d{2}-\d{2})">\s*[\d.]+\s*\|\s*(\d{2}:\d{2})/);
      if (!t) continue;
      const link = c.match(/class="title-event">\s*<a href="([^"]+)">([\s\S]*?)<\/a>\s*(?:<span>([\s\S]*?)<\/span>)?/);
      const venue = c.match(/text-event-address">\s*<a href="[^"]*\/([^/"]+)\/[^/"]+">([\s\S]*?)<\/a>/);
      events.push({
        source: 'Kulturkalender', date: t[1], time: t[2],
        title: text(link?.[2]), teaser: text(link?.[3]), url: link?.[1] ?? '',
        venue: text(venue?.[2]), city: venue ? capitalize(venue[1]) : '',
        category: text((c.match(/title-event-breadcrumb">([\s\S]*?)<\/div>/) || [])[1]),
        image: decode((c.match(/<img[^>]+class="media"[^>]*src="([^"]+)"/) || [])[1] ?? ''),
      });
    }
  }
  // Touristische Dauerbrenner (fast täglich gleicher Titel) verdrängen sonst alles andere.
  const daysPerTitle = {};
  for (const e of events) (daysPerTitle[e.title] ??= new Set()).add(e.date);
  return events.filter((e) => daysPerTitle[e.title].size < DAYS_AHEAD / 2);
}
const capitalize = (s) => s.replace(/-/g, ' ').replace(/(^|\s)\S/g, (m) => m.toUpperCase());

// ---------- sachs.weiter (Website zum Instagram-Account) ----------

const SW = 'https://www.sachsweiter.de';
const jsonLd = (html) => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
  .flatMap(([, j]) => { try { return [JSON.parse(j)]; } catch { return []; } });
// Luftlinie zur Altstadt in km; alles darüber zählt als Umland.
const kmFromDresden = ({ latitude, longitude }) =>
  Math.hypot((latitude - 51.0504) * 111.2, (longitude - 13.7373) * 70) || 0;
const SW_MAX_SPAN_DAYS = 4;

async function sachsweiter() {
  const html = await get(`${SW}/dresden/events`);
  const categories = {};
  for (const [, cat, title] of html.matchAll(/class="sw-eyebrow"[^>]*>(?:<span[^>]*>[^<]*<\/span>)?([^<]+)<\/span><\/div><h3 class="sw-event-title">([^<]+)<\/h3>/g)) {
    categories[decode(title).trim()] = decode(cat).trim();
  }
  const events = [];
  for (const e of jsonLd(html).filter((d) => d['@type'] === 'Event')) {
    const start = new Date(e.startDate.slice(0, 10));
    const end = new Date((e.endDate || e.startDate).slice(0, 10));
    // Ausstellungen und Spielzeiten über Wochen laufen sonst täglich mit.
    if ((end - start) / 864e5 > SW_MAX_SPAN_DAYS) continue;
    const place = e.location || {};
    const local = place.geo ? kmFromDresden(place.geo) < 12 : /dresden/i.test(place.name || '');
    const title = decode(e.name);
    for (const d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
      events.push({
        source: 'sachs.weiter', date: isoDate(d), time: (e.startDate.match(/T(\d{2}:\d{2})/) || [])[1] ?? '',
        title, venue: decode(place.name || '').replace(/,\s*Dresden$/, ''), city: local ? 'Dresden' : 'Umland',
        category: categories[title] || '', teaser: decode(e.description || ''), url: e.url || `${SW}/dresden/events`,
      });
    }
  }
  return events;
}

async function sachsweiterStories() {
  const list = jsonLd(await get(`${SW}/dresden/stories`)).find((d) => d['@type'] === 'CollectionPage');
  const cutoff = Date.now() - NEWS_MAX_AGE_DAYS * 864e5;
  const stories = [];
  for (const { url } of list?.mainEntity?.itemListElement ?? []) {
    try {
      const a = jsonLd(await get(url)).find((d) => d['@type'] === 'Article');
      if (!a || +new Date(a.datePublished) < cutoff) continue;
      stories.push({
        source: 'sachs.weiter', title: a.headline, url, published: new Date(a.datePublished).toISOString(),
        image: [].concat(a.image ?? [])[0] ?? '', teaser: truncate(a.description ?? '', 220),
      });
    } catch {}
  }
  return stories;
}

// Rauze liefert Bilder nur auf der Termin-Seite (og:image).
async function addRauzeImages(events) {
  const queue = events.filter((e) => e.source === 'Rauze' && e.url);
  const worker = async () => {
    for (let e; (e = queue.shift()); ) {
      try {
        const html = await get(e.url);
        const m = html.match(/<meta[^>]+content="([^"]+)"[^>]+property="og:image"/) || html.match(/property="og:image"[^>]+content="([^"]+)"/);
        if (m) e.image = decode(m[1]);
      } catch {}
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
}

// ---------- Märkte ----------

const KERAMIK = 'https://keramikmarkt-dresden.de/';
const MONTHS = 'Januar Februar März April Mai Juni Juli August September Oktober November Dezember'.split(' ');

async function marketCalendar() {
  const html = await get('https://flohmarkt-sachsen.de/termine/');
  const events = [];
  for (const block of html.split('class="em-item-name"').slice(1)) {
    const link = block.match(/href="(https:\/\/flohmarkt-sachsen\.de\/markttermine\/[^"]+)">([^<]+)<\/a>/);
    // Die Hofewiese ist im Kalender unter Langebrück gelistet.
    const location = text(block.match(/em-event-meta-location">([\s\S]*?)<\/div>/)?.[1])
      .replace(/^Langebrück, Hofewiese\b/, 'Dresden, Hofewiese Langebrück');
    if (!link || !location.startsWith('Dresden,')) continue;

    // Serienlinks enthalten teils mehrere Daten. Maßgeblich ist der angezeigte Termin.
    const when = text(block.match(/em-event-meta-datetime">([\s\S]*?)<\/div>/)?.[1]);
    const date = when.match(/(\d{1,2})\. (\S+) (\d{4})/);
    const month = MONTHS.indexOf(date?.[2]) + 1;
    if (!month) continue;
    const hours = when.match(/(\d{2}:\d{2})\s*[–-]\s*(\d{2}:\d{2})/);
    const title = text(link[2]);
    events.push({
      source: 'Flohmarkt Sachsen', url: decode(link[1]), title,
      date: `${date[3]}-${pad(month)}-${pad(date[1])}`, time: hours?.[1] ?? '',
      endTime: hours?.[2] ?? '',
      city: 'Dresden', venue: location.slice('Dresden,'.length).trim(),
      category: /Kreativmarkt|Kunstmarkt/i.test(title) ? 'Kreativmarkt' : 'Flohmarkt',
      teaser: hours ? `Geöffnet von ${hours[1]} bis ${hours[2]} Uhr.` : '',
    });
  }
  return events;
}

async function ceramicsMarket() {
  const page = text(await get(KERAMIK));
  const dates = page.match(/(\d{1,2})\.\s*(?:\+|und|&|–|-)\s*(\d{1,2})\. September (\d{4})/i);
  if (!dates) return [];
  const hours = page.slice(dates.index + dates[0].length).match(/^\s*(?:jeweils )?(?:von )?(\d{1,2})\s*(?:–|-|bis)\s*(\d{1,2}) Uhr/);
  return dates.slice(1, 3).map((day) => ({
    source: 'Keramikmarkt Dresden', title: 'Keramikmarkt am Goldenen Reiter',
    date: `${dates[3]}-09-${pad(day)}`, time: hours ? pad(hours[1]) + ':00' : '',
    endTime: hours ? pad(hours[2]) + ':00' : '',
    venue: 'Hauptstraße', city: 'Dresden', category: 'Keramikmarkt', url: KERAMIK,
    teaser: hours ? `Geöffnet von ${hours[1]} bis ${hours[2]} Uhr.` : '',
  }));
}

// ---------- News ----------

async function rssNews({ source, url }) {
  const xml = await get(url);
  const cutoff = Date.now() - NEWS_MAX_AGE_DAYS * 864e5;
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(([, it]) => {
    const published = new Date(text(tag(it, 'pubDate')));
    const content = decode(tag(it, 'content:encoded') || tag(it, 'description'));
    const img = (it.match(/<media:(?:content|thumbnail)[^>]+url="([^"]+)"/) || content.match(/<img[^>]+src="([^"]+)"/) || [])[1];
    return {
      source, title: text(tag(it, 'title')), url: text(tag(it, 'link')),
      published: published.toISOString(), image: img ? decode(img) : '',
      teaser: truncate(text(tag(it, 'description')).replace(/Der Beitrag .* erschien zuerst auf .*$/, ''), 220),
    };
  }).filter((n) => +new Date(n.published) >= cutoff);
}
const truncate = (s, n) => (s.length > n ? s.slice(0, n).replace(/\s\S*$/, '') + ' …' : s);

// ---------- Zusammenbau ----------

async function collect(label, fn) {
  try {
    const items = await fn();
    console.log(`✓ ${label}: ${items.length}`);
    return { items, error: null };
  } catch (e) {
    console.warn(`✗ ${label}: ${e.message}`);
    return { items: [], error: `${label}: ${e.message}` };
  }
}

const results = await Promise.all([
  collect('Sachsenpunk', sachsenpunk),
  collect('Rauze', rauze),
  collect('Kulturkalender', kulturkalender),
  collect('sachs.weiter', sachsweiter),
  collect('Flohmarkt Sachsen', marketCalendar),
  collect('Keramikmarkt Dresden', ceramicsMarket),
  collect('sachs.weiter Stories', sachsweiterStories),
  ...NEWS_FEEDS.map((f) => collect(f.source, () => rssNews(f))),
]);

const [sp, rz, kk, sw, calendar, ceramics, ...news] = results;
// Sachsenpunk-Konzerte, die Rauze auch hat: Rauze-Eintrag behalten (Bild, Uhrzeit), Line-up übernehmen.
const rauzeEvents = rz.items.filter((e) => inRange(e.date));
const sachsenpunkEvents = sp.items.filter((s) => {
  const twin = rauzeEvents.find((r) => r.date === s.date && r.title.length > 2 && s.title.toLowerCase().includes(r.title.toLowerCase()));
  if (!twin) return true;
  if (!twin.teaser) twin.teaser = s.title;
  return false;
});

const seen = new Set();
const markets = [...calendar.items, ...ceramics.items];
const events = [...markets, ...rz.items, ...sachsenpunkEvents, ...kk.items, ...sw.items]
  .filter((e) => inRange(e.date) && e.title && !SKIP_CATEGORIES[e.source]?.includes(e.category))
  .filter((e) => {
    const key = `${e.date}|${e.title.toLowerCase().replace(/\W+/g, '').slice(0, 24)}`;
    return seen.has(key) ? false : seen.add(key);
  })
  .sort((a, b) => (a.date + (a.time || '99')).localeCompare(b.date + (b.time || '99')));

await addRauzeImages(events);

const data = {
  generated: new Date().toISOString(),
  events,
  news: news.flatMap((r) => r.items).sort((a, b) => b.published.localeCompare(a.published)),
  errors: results.map((r) => r.error).filter(Boolean),
};

const template = await readFile(path.join(DIR, 'template.html'), 'utf8');
const json = JSON.stringify(data).replace(/</g, '\\u003c');
await mkdir(path.join(DIR, 'docs'), { recursive: true });
await writeFile(path.join(DIR, 'docs', 'index.html'), template.replace('/*__DATA__*/null', json));
console.log(`→ docs/index.html: ${data.events.length} Events, ${data.news.length} News`);
