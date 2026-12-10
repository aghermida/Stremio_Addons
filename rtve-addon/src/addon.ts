import { config } from './config.js';
import { getCinemetaSeries } from './cinemeta.js';
import {
  FILM_TYPE,
  getEpisodes,
  getFilmIndex,
  getProgram,
  getPrograms,
  getStream,
  getVideo,
  normalize,
  type Program,
  type Video,
} from './rtve.js';

const PROGRAM_PREFIX = 'rtve:p:';
const VIDEO_PREFIX = 'rtve:v:';

const DOC_TYPES = ['Documental', 'Documental Original', 'Reportajes Factual'];

type Group = 'series' | 'documentales' | 'programas';

function groupOf(p: Program): Group | null {
  if (p.programType === FILM_TYPE) return null;
  if (p.programType?.startsWith('Serie')) return 'series';
  if (p.programType && DOC_TYPES.includes(p.programType)) return 'documentales';
  return 'programas';
}

const genreOf = (p: Program) => p.programType ?? 'Otros';

async function programsIn(group: Group): Promise<Program[]> {
  return (await getPrograms()).filter((p) => groupOf(p) === group);
}

const genresOf = (programs: Program[]) => [...new Set(programs.map(genreOf))].sort((a, b) => a.localeCompare(b, 'es'));

export async function getManifest(baseUrl: string) {
  const [series, docs, shows, filmIndex] = await Promise.all([
    programsIn('series'),
    programsIn('documentales'),
    programsIn('programas'),
    getFilmIndex(),
  ]);
  const filmGenres = [...filmIndex.byContainer.keys()].sort((a, b) => a.localeCompare(b, 'es'));

  const paged = (id: string, name: string, type: string, genres: string[], required = false) => ({
    id,
    type,
    name,
    extra: [{ name: 'genre', options: genres, isRequired: required }, { name: 'skip' }],
  });

  return {
    id: 'dev.sandokan.rtve',
    version: '1.0.0',
    name: 'RTVE Play',
    description: 'Series, documentales, programas y cine de RTVE Play.',
    logo: `${baseUrl}/logo.png`,
    resources: [
      'catalog',
      { name: 'meta', types: ['series', 'movie'], idPrefixes: ['rtve:'] },
      // 'tt' lets the addon answer IMDb-based stream requests for films RTVE carries.
      { name: 'stream', types: ['series', 'movie'], idPrefixes: ['rtve:', 'tt'] },
    ],
    types: ['series', 'movie'],
    catalogs: [
      paged('rtve-series', 'RTVE · Series', 'series', genresOf(series)),
      paged('rtve-documentales', 'RTVE · Documentales', 'series', genresOf(docs)),
      paged('rtve-programas', 'RTVE · Programas', 'series', genresOf(shows)),
      paged('rtve-cine', 'RTVE · Cine', 'movie', filmGenres, true),
      { id: 'rtve-search', type: 'series', name: 'RTVE Play', extra: [{ name: 'search', isRequired: true }] },
    ],
    behaviorHints: { configurable: false },
  };
}

// ---- catalogs ---------------------------------------------------------------

const programMeta = (p: Program) => ({
  id: PROGRAM_PREFIX + p.id,
  type: 'series',
  name: p.name,
  poster: p.poster,
  background: p.background,
  logo: p.logo,
  description: p.description,
});

// RTVE only publishes 16:9 stills for films. When the film has an IMDb id, use
// the standard vertical poster (same source Stremio uses for the rest of the
// catalogue); otherwise fall back to the still and flag it as landscape.
const filmMeta = (v: Video) => ({
  id: VIDEO_PREFIX + v.id,
  type: 'movie',
  name: v.title,
  poster: v.imdb ? `https://images.metahub.space/poster/medium/${v.imdb}/img` : v.thumbnail,
  posterShape: v.imdb ? 'poster' : 'landscape',
  background: v.thumbnail,
  description: v.description,
});

export async function getCatalog(type: string, id: string, extra: URLSearchParams) {
  const skip = Number(extra.get('skip') ?? 0) || 0;
  const genre = extra.get('genre');

  if (id === 'rtve-search') {
    const q = normalize(extra.get('search') ?? '').trim();
    if (!q) return { metas: [] };
    const hits = (await getPrograms()).filter((p) => p.programType !== FILM_TYPE && normalize(p.name).includes(q));
    // Prefix matches first.
    hits.sort((a, b) => Number(normalize(b.name).startsWith(q)) - Number(normalize(a.name).startsWith(q)));
    return { metas: hits.slice(0, 50).map(programMeta) };
  }

  if (id === 'rtve-cine') {
    const { byContainer } = await getFilmIndex();
    const films = byContainer.get(genre ?? '') ?? [...byContainer.values()][0] ?? [];
    return { metas: films.slice(skip, skip + config.pageSize).map(filmMeta) };
  }

  const group = ({ 'rtve-series': 'series', 'rtve-documentales': 'documentales', 'rtve-programas': 'programas' } as const)[
    id as 'rtve-series'
  ];
  if (!group) return { metas: [] };
  let list = await programsIn(group);
  if (genre) list = list.filter((p) => genreOf(p) === genre);
  return { metas: list.slice(skip, skip + config.pageSize).map(programMeta) };
}

// ---- meta -------------------------------------------------------------------

export async function getMeta(type: string, id: string) {
  if (id.startsWith(PROGRAM_PREFIX)) {
    const p = await getProgram(id.slice(PROGRAM_PREFIX.length));
    if (!p) return { meta: null };
    const episodes = await getEpisodes(p.id, config.maxEpisodes);
    return {
      meta: {
        ...programMeta(p),
        genres: p.genres,
        cast: p.cast,
        director: p.directors,
        videos: episodes.map((v) => ({
          id: VIDEO_PREFIX + v.id,
          title: v.title,
          released: v.published ?? new Date(0).toISOString(),
          season: v.season ?? 1,
          episode: v.episode ?? 1,
          thumbnail: v.thumbnail,
          overview: v.description,
        })),
      },
    };
  }

  if (id.startsWith(VIDEO_PREFIX)) {
    const v = await getVideo(id.slice(VIDEO_PREFIX.length));
    if (!v) return { meta: null };
    return {
      meta: {
        ...filmMeta(v),
        releaseInfo: v.year ? String(v.year) : undefined,
        released: v.published,
        runtime: v.duration ? `${Math.round(v.duration / 60000)} min` : undefined,
        director: v.directors,
        cast: v.cast,
      },
    };
  }
  return { meta: null };
}

// ---- streams ----------------------------------------------------------------

export async function getStreams(type: string, id: string) {
  if (id.startsWith(VIDEO_PREFIX)) return { streams: await streamsFor(id.slice(VIDEO_PREFIX.length)) };

  // IMDb id of a film (no season/episode part): match against RTVE's films.
  if (type === 'movie' && /^tt\d+$/.test(id)) {
    const matches = (await getFilmIndex()).byImdb.get(id) ?? [];
    const all = await Promise.all(matches.map((v) => streamsFor(v.id, matches.length > 1 ? v.title : undefined)));
    return { streams: all.flat() };
  }

  // IMDb episode id (tt…:season:episode): match the RTVE program, then the episode.
  const ep = type === 'series' ? id.match(/^(tt\d+):(\d+):(\d+)$/) : null;
  if (ep) return { streams: await seriesStreams(ep[1], Number(ep[2]), Number(ep[3])) };

  return { streams: [] };
}

const dayDiff = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;

async function seriesStreams(imdb: string, season: number, episode: number) {
  const [meta, programs] = await Promise.all([getCinemetaSeries(imdb), getPrograms()]);

  // Program match: RTVE's own IMDb id first, then an exact name match.
  let candidates = programs.filter((p) => p.imdb === imdb);
  if (!candidates.length && meta) {
    const name = normalize(meta.name);
    candidates = programs.filter((p) => p.programType !== FILM_TYPE && normalize(p.name) === name);
  }
  if (!candidates.length) return [];

  // Cinemeta may number seasons by year, so the air date is the primary key.
  const date = meta?.videos.find((v) => v.season === season && v.episode === episode)?.released?.slice(0, 10);

  const found: { prog: Program; video: Video }[] = [];
  for (const prog of candidates) {
    const eps = await getEpisodes(prog.id, config.maxEpisodes);
    let m = date ? eps.filter((e) => e.aired === date) : [];
    if (!m.length && date) m = eps.filter((e) => e.aired && dayDiff(e.aired, date) <= 1);
    // Plain 1-based numbering (not years) can be compared to RTVE's directly.
    if (!m.length && season < 1900) m = eps.filter((e) => e.season === season && e.episode === episode);
    m.forEach((video) => found.push({ prog, video }));
  }

  const multiple = found.length > 1;
  const all = await Promise.all(
    found.map(({ prog, video }) => streamsFor(video.id, multiple ? `${prog.name}: ${video.title}` : undefined))
  );
  return all.flat();
}

async function streamsFor(videoId: string, label?: string) {
  const info = await getStream(videoId);
  // No plain source: DRM-only, geo-blocked or expired.
  const subtitles = info.subtitles.map((s, i) => ({ id: `rtve-${i}`, lang: s.lang, url: s.url }));
  return info.sources.map((src) => ({
    name: 'RTVE Play',
    description: `HLS · ${src.label}${label ? `
${label}` : ''}`,
    url: src.url,
    subtitles,
  }));
}
