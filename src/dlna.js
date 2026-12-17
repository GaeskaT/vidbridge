import { escapeXml } from './util.js';

export class DlnaError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DlnaError';
  }
}

function avService(tv) {
  const service = tv?.services?.avTransport;
  if (!service || !service.controlURL || !service.serviceType) {
    throw new DlnaError('This TV did not advertise DLNA (AVTransport) casting. Open the TV portal in the TV browser instead.');
  }
  return service;
}

async function soap(controlUrl, serviceType, action, args) {
  const body =
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
    `<s:Body><u:${action} xmlns:u="${serviceType}">` +
    args.map(([key, value]) => `<${key}>${escapeXml(String(value))}</${key}>`).join('') +
    `</u:${action}></s:Body></s:Envelope>`;
  let res;
  try {
    res = await fetch(controlUrl, {
      method: 'POST',
      headers: {
        'content-type': 'text/xml; charset="utf-8"',
        soapaction: `"${serviceType}#${action}"`,
      },
      body,
      signal: AbortSignal.timeout(8000),
    });
  } catch (err) {
    throw new DlnaError(`The TV did not respond to the ${action} command (${err.name === 'TimeoutError' ? 'timeout' : err.message})`);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const code = /<errorCode>(\d+)<\/errorCode>/.exec(text)?.[1];
    throw new DlnaError(`The TV rejected the ${action} command${code ? ` (UPnP error ${code})` : ` (HTTP ${res.status})`}`);
  }
  return res.text().catch(() => '');
}

function didl(title, url, mime) {
  return (
    '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">' +
    '<item id="0" parentID="-1" restricted="1">' +
    `<dc:title>${escapeXml(title || 'Video')}</dc:title>` +
    '<upnp:class>object.item.videoItem</upnp:class>' +
    (mime ? `<res protocolInfo="http-get:*:${escapeXml(mime)}:*">${escapeXml(url)}</res>` : '') +
    '</item></DIDL-Lite>'
  );
}

export function guessMime(url) {
  const pathname = (() => {
    try {
      return new URL(url).pathname.toLowerCase();
    } catch {
      return '';
    }
  })();
  if (pathname.endsWith('.m3u8')) return 'application/vnd.apple.mpegurl';
  if (pathname.endsWith('.webm')) return 'video/webm';
  if (pathname.endsWith('.mkv')) return 'video/x-matroska';
  if (pathname.endsWith('.mp4') || pathname.endsWith('.m4v')) return 'video/mp4';
  if (pathname.endsWith('.ts')) return 'video/mp2t';
  return 'video/mp4';
}

export async function castToTv(tv, { url, title, mime }) {
  const service = avService(tv);
  await soap(service.controlURL, service.serviceType, 'SetAVTransportURI', [
    ['InstanceID', 0],
    ['CurrentURI', url],
    ['CurrentURIMetaData', didl(title, url, mime)],
  ]);
  await soap(service.controlURL, service.serviceType, 'Play', [
    ['InstanceID', 0],
    ['Speed', '1'],
  ]);
}

export async function controlTv(tv, action) {
  const allowed = new Set(['Play', 'Pause', 'Stop']);
  if (!allowed.has(action)) throw new DlnaError('Unsupported TV command');
  const service = avService(tv);
  const args = action === 'Play' ? [['InstanceID', 0], ['Speed', '1']] : [['InstanceID', 0]];
  await soap(service.controlURL, service.serviceType, action, args);
}
