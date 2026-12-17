const HLS_SAMPLE = 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8';

function svgPoster(title, tag, c1, c2) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="540" viewBox="0 0 360 540"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${c1}"/><stop offset="1" stop-color="${c2}"/></linearGradient></defs><rect width="360" height="540" fill="url(#g)"/><circle cx="305" cy="80" r="130" fill="rgba(255,255,255,0.10)"/><circle cx="30" cy="480" r="150" fill="rgba(0,0,0,0.20)"/><text x="26" y="430" font-family="Segoe UI,Arial,sans-serif" font-size="32" font-weight="700" fill="#ffffff">${title}</text><text x="26" y="470" font-family="Segoe UI,Arial,sans-serif" font-size="17" fill="rgba(255,255,255,0.82)">${tag}</text><text x="26" y="40" font-family="Segoe UI,Arial,sans-serif" font-size="14" font-weight="700" letter-spacing="2" fill="rgba(255,255,255,0.7)">VIDBRIDGE DEMO</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

const MOVIE_SOURCES = {
  'demo:bbb': {
    name: 'Big Buck Bunny',
    releaseInfo: '2008',
    runtime: '9m 56s',
    durationSec: 596,
    genres: ['Animation', 'Comedy', 'Short'],
    poster: svgPoster('Big Buck Bunny', 'Open Movie', '#f59e0b', '#b45309'),
    description: 'A gentle giant rabbit takes sweet revenge on three bullying rodents in the Blender Foundation open movie that became a streaming test classic. Demo sources: a public MP4 mirror and an HLS test stream.',
    sources: [
      { label: 'Demo MP4 • 720p', detail: 'Progressive MP4 over HTTP Range (public mirror)', url: 'https://media.w3.org/2010/05/bunny/movie.mp4' },
      { label: 'Demo HLS • adaptive', detail: 'HLS test stream (multi-bitrate)', url: HLS_SAMPLE },
    ],
  },
  'demo:sintel': {
    name: 'Sintel',
    releaseInfo: '2010',
    runtime: '14m 48s',
    durationSec: 888,
    genres: ['Animation', 'Fantasy', 'Short'],
    poster: svgPoster('Sintel', 'Open Movie', '#0ea5e9', '#1e3a8a'),
    description: 'A lone warrior named Sintel searches for the dragon she once nursed back to health. A Blender Foundation open movie. Demo sources: the full film as an MP4 mirror plus a short trailer for quick testing.',
    sources: [
      { label: 'Demo MP4 • full film', detail: 'Progressive MP4 over HTTP Range (public mirror)', url: 'https://archive.org/download/Sintel/sintel-2048-surround.mp4' },
      { label: 'Demo MP4 • trailer', detail: 'Short trailer clip for a quick playback test', url: 'https://media.w3.org/2010/05/sintel/trailer.mp4' },
    ],
  },
  'demo:ed': {
    name: 'Elephants Dream',
    releaseInfo: '2006',
    runtime: '10m 54s',
    durationSec: 654,
    genres: ['Animation', 'Sci-Fi', 'Short'],
    poster: svgPoster('Elephants Dream', 'Open Movie', '#8b5cf6', '#4c1d95'),
    description: 'Two strangers explore a vast mechanical world that shifts around them. The first Blender Foundation open movie. Demo source: a public MP4 mirror.',
    sources: [
      { label: 'Demo MP4 • 512kbps', detail: 'Progressive MP4 over HTTP Range (public mirror)', url: 'https://archive.org/download/ElephantsDream/ed_1024_512kb.mp4' },
    ],
  },
  'demo:tears': {
    name: 'Tears of Steel',
    releaseInfo: '2012',
    runtime: '12m 14s',
    durationSec: 734,
    genres: ['Sci-Fi', 'Action', 'Short'],
    poster: svgPoster('Tears of Steel', 'Open Movie', '#10b981', '#064e3b'),
    description: 'A team of warriors and scientists gather at the Oude Kerk in Amsterdam to stage a crucial event in a future where robots have taken over. Demo sources: two public HLS test streams of the film.',
    sources: [
      { label: 'Demo HLS • adaptive', detail: 'HLS multi-bitrate stream (Unified Streaming demo)', url: 'https://demo.unified-streaming.com/k8s/features/stable/video/tears-of-steel/tears-of-steel.ism/.m3u8' },
      { label: 'Demo HLS • alternate', detail: 'HLS test stream with audio and subtitle tracks', url: 'https://test-streams.mux.dev/tos_ismc/main.m3u8' },
    ],
  },
};

const MOVIE_IDS = ['demo:bbb', 'demo:sintel', 'demo:ed', 'demo:tears'];

function movieMeta(id) {
  const item = MOVIE_SOURCES[id];
  if (!item) return null;
  return {
    id,
    type: 'movie',
    name: item.name,
    poster: item.poster,
    background: item.poster,
    logo: null,
    description: item.description,
    releaseInfo: item.releaseInfo,
    runtime: item.runtime,
    genres: item.genres,
    imdbRating: null,
  };
}

const SERIES_ID = 'demo:series';
const EPISODES = MOVIE_IDS.map((movieId, index) => {
  const movie = MOVIE_SOURCES[movieId];
  return {
    id: `${SERIES_ID}:1:${index + 1}`,
    season: 1,
    episode: index + 1,
    title: movie.name,
    overview: movie.description,
    thumbnail: movie.poster,
    released: `${movie.releaseInfo}-01-01T00:00:00.000Z`,
    movieId,
  };
});

function seriesMeta() {
  const poster = svgPoster('Blender Shorts', 'Demo Series', '#ec4899', '#701a75');
  return {
    id: SERIES_ID,
    type: 'series',
    name: 'Blender Shorts',
    poster,
    background: poster,
    logo: null,
    description: 'A demo series with four episodes: Big Buck Bunny, Sintel, Elephants Dream and Tears of Steel. Use it to try episode selection, resume points and progress tracking without connecting an account.',
    releaseInfo: '2006–2012',
    genres: ['Animation', 'Sci-Fi', 'Short'],
    imdbRating: null,
    videos: EPISODES.map(({ movieId, ...video }) => video),
  };
}

const CATALOGS = [
  { addon: 'demo', addonName: 'VidBridge Demo', addonLogo: null, id: 'movies', type: 'movie', name: 'Demo Movies', extras: [{ name: 'search', isRequired: false, options: [] }], searchable: true, genres: [], logo: null },
  { addon: 'demo', addonName: 'VidBridge Demo', addonLogo: null, id: 'shorts', type: 'series', name: 'Demo Series', extras: [{ name: 'search', isRequired: false, options: [] }], searchable: true, genres: [], logo: null },
];

function allMetas() {
  return [...MOVIE_IDS.map(movieMeta), seriesMeta()];
}

function matches(meta, query) {
  const haystack = [meta.name, meta.description, ...(meta.genres || [])].join(' ').toLowerCase();
  return query.toLowerCase().split(/\s+/).filter(Boolean).every((word) => haystack.includes(word));
}

export class DemoProvider {
  listCatalogs() {
    return CATALOGS.map((catalog) => ({ ...catalog }));
  }

  homeRows() {
    return CATALOGS.map((catalog) => ({
      ...catalog,
      metas: allMetas().filter((meta) => meta.type === catalog.type),
    }));
  }

  async catalog({ id, type, skip = 0, search }) {
    const base = id === 'movies' ? MOVIE_IDS.map(movieMeta) : [seriesMeta()];
    const filtered = search ? base.filter((meta) => matches(meta, search)) : base;
    const start = Number.isFinite(skip) && skip > 0 ? Math.floor(skip) : 0;
    const metas = filtered.slice(start, start + 24);
    return { metas, hasMore: start + metas.length < filtered.length, nextSkip: start + metas.length };
  }

  async search(query) {
    return allMetas().filter((meta) => matches(meta, query));
  }

  async meta(type, id) {
    let meta = null;
    if (type === 'series' && id === SERIES_ID) meta = seriesMeta();
    else if (type === 'movie' && MOVIE_SOURCES[id]) meta = movieMeta(id);
    if (!meta) return null;
    return { meta, addonName: 'VidBridge Demo', addon: 'demo' };
  }

  async streams(type, id) {
    let movieId = id;
    if (type === 'series') {
      const episode = EPISODES.find((entry) => entry.id === id);
      movieId = episode?.movieId || null;
    }
    const sources = MOVIE_SOURCES[movieId]?.sources;
    if (!sources) return [];
    return sources.map((source, index) => ({
      key: `demo-${index}`,
      name: source.label,
      title: source.detail,
      url: source.url,
      playable: true,
      addonName: 'VidBridge Demo',
      addonId: 'demo',
    }));
  }
}
