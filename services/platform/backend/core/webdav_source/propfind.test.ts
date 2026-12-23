import { describe, expect, it } from 'vitest';

import { WebdavSourceError } from './connection.ts';
import {
  PROPFIND_BODY,
  PROPFIND_IDS_BODY,
  isIgnoredName,
  readMultistatus,
} from './propfind.ts';

const read = (
  xml: string,
  args: {
    basePath?: string;
    requestPath: string;
    maxChildren?: number;
    truncate?: boolean;
  },
) =>
  readMultistatus(xml, {
    basePath: args.basePath ?? '',
    requestPath: args.requestPath,
    maxChildren: args.maxChildren ?? 100,
    ...(args.truncate === undefined ? {} : { truncate: args.truncate }),
  });

/** What Apache's mod_dav — the server under Synology's WebDAV Server and a
 * great many others — answers to a Depth: 1 listing of `/Shared/Contracts/`. */
const APACHE = `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
<D:response xmlns:lp1="DAV:" xmlns:lp2="http://apache.org/dav/props/">
<D:href>/Shared/Contracts/</D:href>
<D:propstat><D:prop>
<lp1:resourcetype><D:collection/></lp1:resourcetype>
<lp1:getlastmodified>Tue, 01 Dec 2026 09:30:00 GMT</lp1:getlastmodified>
<lp1:getetag>"1f-62a-5c1"</lp1:getetag>
</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>
</D:response>
<D:response xmlns:lp1="DAV:" xmlns:lp2="http://apache.org/dav/props/">
<D:href>/Shared/Contracts/Offer%20%232.pdf</D:href>
<D:propstat><D:prop>
<lp1:resourcetype/>
<lp1:getcontentlength>48213</lp1:getcontentlength>
<lp1:getlastmodified>Mon, 30 Nov 2026 14:00:05 GMT</lp1:getlastmodified>
<lp1:getetag>"bc55-62a-5c0"</lp1:getetag>
<lp1:getcontenttype>application/pdf</lp1:getcontenttype>
</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>
</D:response>
<D:response xmlns:lp1="DAV:" xmlns:lp2="http://apache.org/dav/props/">
<D:href>/Shared/Contracts/2026/</D:href>
<D:propstat><D:prop>
<lp1:resourcetype><D:collection/></lp1:resourcetype>
<lp1:getlastmodified>Sun, 29 Nov 2026 08:00:00 GMT</lp1:getlastmodified>
</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>
</D:response>
<D:response xmlns:lp1="DAV:" xmlns:lp2="http://apache.org/dav/props/">
<D:href>/Shared/Contracts/@eaDir/</D:href>
<D:propstat><D:prop><lp1:resourcetype><D:collection/></lp1:resourcetype></D:prop>
<D:status>HTTP/1.1 200 OK</D:status></D:propstat>
</D:response>
<D:response xmlns:lp1="DAV:" xmlns:lp2="http://apache.org/dav/props/">
<D:href>/Shared/Contracts/~$Offer.docx</D:href>
<D:propstat><D:prop><lp1:resourcetype/><lp1:getcontentlength>162</lp1:getcontentlength></D:prop>
<D:status>HTTP/1.1 200 OK</D:status></D:propstat>
</D:response>
</D:multistatus>`;

describe('PROPFIND_BODY', () => {
  it('asks only for what a sync reads', () => {
    for (const prop of [
      'resourcetype',
      'getcontentlength',
      'getlastmodified',
      'getetag',
      'getcontenttype',
    ]) {
      expect(PROPFIND_BODY).toContain(`<d:${prop}/>`);
    }
    expect(PROPFIND_BODY).not.toContain('allprop');
  });
});

describe('readMultistatus — an Apache-style server', () => {
  const result = read(APACHE, { requestPath: '/Shared/Contracts' });

  it('finds the folder asked for', () => {
    expect(result.self).toMatchObject({
      path: '/Shared/Contracts',
      name: 'Contracts',
      isCollection: true,
    });
  });

  it('lists the files and folders directly under it, litter left out [WDSRC-R8]', () => {
    expect(result.children.map((entry) => entry.path)).toEqual([
      '/Shared/Contracts/Offer #2.pdf',
      '/Shared/Contracts/2026',
    ]);
  });

  it('reads size, modified time, validator and type of a file', () => {
    const [file] = result.children;
    expect(file).toEqual({
      path: '/Shared/Contracts/Offer #2.pdf',
      name: 'Offer #2.pdf',
      isCollection: false,
      size: 48213,
      modifiedAt: Date.parse('Mon, 30 Nov 2026 14:00:05 GMT'),
      etag: '"bc55-62a-5c0"',
      contentType: 'application/pdf',
    });
  });

  it('gives a folder no size', () => {
    expect(result.children[1]).toMatchObject({
      isCollection: true,
      size: 0,
    });
  });
});

describe('readMultistatus — other servers’ habits', () => {
  it('reads hrefs relative to the path a server mounts its files under (Nextcloud)', () => {
    const xml = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">
<d:response><d:href>/remote.php/dav/files/ada/Docs/</d:href>
<d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype><d:getlastmodified>Tue, 01 Dec 2026 09:30:00 GMT</d:getlastmodified><d:getetag>"abc"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
<d:propstat><d:prop><d:getcontentlength/><d:getcontenttype/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response>
<d:response><d:href>/remote.php/dav/files/ada/Docs/m%C3%BCller.docx</d:href>
<d:propstat><d:prop><d:resourcetype/><d:getcontentlength>2048</d:getcontentlength><d:getlastmodified>Tue, 01 Dec 2026 09:31:00 GMT</d:getlastmodified><d:getetag>"def"</d:getetag><d:getcontenttype>application/vnd.openxmlformats-officedocument.wordprocessingml.document</d:getcontenttype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
</d:multistatus>`;
    const result = read(xml, {
      basePath: '/remote.php/dav/files/ada',
      requestPath: '/Docs',
    });
    expect(result.self.path).toBe('/Docs');
    expect(result.children).toHaveLength(1);
    expect(result.children[0]).toMatchObject({
      path: '/Docs/müller.docx',
      size: 2048,
    });
  });

  it('reads absolute URLs and attribute-carrying property elements (IIS)', () => {
    const xml = `<?xml version="1.0"?>
<a:multistatus xmlns:b="urn:uuid:c2f41010-65b3-11d1-a29f-00aa00c14882/" xmlns:a="DAV:">
<a:response><a:href>http://files.corp.example/dav/reports/</a:href>
<a:propstat><a:status>HTTP/1.1 200 OK</a:status><a:prop><a:resourcetype><a:collection/></a:resourcetype></a:prop></a:propstat></a:response>
<a:response><a:href>http://files.corp.example/dav/reports/q3.xlsx</a:href>
<a:propstat><a:status>HTTP/1.1 200 OK</a:status><a:prop><a:resourcetype/><a:getcontentlength b:dt="int">9001</a:getcontentlength><a:getlastmodified b:dt="dateTime.rfc1123">Tue, 01 Dec 2026 09:30:00 GMT</a:getlastmodified></a:prop></a:propstat></a:response>
</a:multistatus>`;
    const result = read(xml, { basePath: '/dav', requestPath: '/reports' });
    expect(result.children).toEqual([
      expect.objectContaining({
        path: '/reports/q3.xlsx',
        size: 9001,
        modifiedAt: Date.parse('Tue, 01 Dec 2026 09:30:00 GMT'),
      }),
    ]);
  });

  it('reads a single response that is an object, not a list (a file)', () => {
    const xml = `<D:multistatus xmlns:D="DAV:"><D:response><D:href>/Shared/a.txt</D:href>
<D:propstat><D:prop><D:resourcetype/><D:getcontentlength>5</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`;
    const result = read(xml, { requestPath: '/Shared/a.txt' });
    expect(result.self).toMatchObject({
      path: '/Shared/a.txt',
      isCollection: false,
      size: 5,
    });
    expect(result.children).toEqual([]);
  });

  it('treats a trailing slash as a folder when a server leaves resourcetype out', () => {
    const xml = `<D:multistatus xmlns:D="DAV:">
<D:response><D:href>/x/</D:href><D:propstat><D:prop/><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>
<D:response><D:href>/x/sub/</D:href><D:propstat><D:prop/><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>
</D:multistatus>`;
    const result = read(xml, { requestPath: '/x' });
    expect(result.children[0]).toMatchObject({ isCollection: true });
  });

  it('skips an entry the server answers 403 for, as one it hides', () => {
    const xml = `<D:multistatus xmlns:D="DAV:">
<D:response><D:href>/x/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>
<D:response><D:href>/x/secret.txt</D:href><D:status>HTTP/1.1 403 Forbidden</D:status></D:response>
<D:response><D:href>/x/ok.txt</D:href><D:propstat><D:prop><D:resourcetype/></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>
</D:multistatus>`;
    const result = read(xml, { requestPath: '/x' });
    expect(result.children.map((entry) => entry.name)).toEqual(['ok.txt']);
  });

  it('matches the folder asked for across Unicode forms and keeps the server spelling', () => {
    const decomposed = 'Zürich'.normalize('NFD');
    const xml = `<D:multistatus xmlns:D="DAV:">
<D:response><D:href>/${encodeURIComponent('Zürich')}/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>
<D:response><D:href>/${encodeURIComponent('Zürich')}/${encodeURIComponent(`Bericht ${decomposed}.pdf`)}</D:href><D:propstat><D:prop><D:resourcetype/></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>
</D:multistatus>`;
    const result = read(xml, { requestPath: `/${decomposed}` });
    expect(result.children[0]?.name).toBe(`Bericht ${decomposed}.pdf`);
  });
});

describe('readMultistatus — what must never read as an empty folder', () => {
  it('fails when the folder asked for is not in the answer [WDSRC-R6]', () => {
    const xml = `<D:multistatus xmlns:D="DAV:"><D:response><D:href>/other/</D:href>
<D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`;
    expect(() => read(xml, { requestPath: '/Shared' })).toThrow(
      expect.objectContaining({ code: 'NOT_WEBDAV' }),
    );
  });

  it.each([
    '<html><body>Welcome to DiskStation</body></html>',
    'not xml at all',
    '<multistatus-ish/>',
    '',
  ])('fails on an answer that is no multistatus: %j [WDSRC-R6]', (xml) => {
    expect(() => read(xml, { requestPath: '/' })).toThrow(WebdavSourceError);
    expect(() => read(xml, { requestPath: '/' })).toThrow(
      expect.objectContaining({ code: 'NOT_WEBDAV' }),
    );
  });

  it('fails past the entries one listing may carry [WDSRC-R7]', () => {
    const rows = Array.from(
      { length: 4 },
      (_, index) =>
        `<D:response><D:href>/x/f${index}.txt</D:href><D:propstat><D:prop><D:resourcetype/></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`,
    ).join('');
    const xml = `<D:multistatus xmlns:D="DAV:"><D:response><D:href>/x/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>${rows}</D:multistatus>`;
    expect(
      read(xml, { requestPath: '/x', maxChildren: 4 }).children,
    ).toHaveLength(4);
    expect(() => read(xml, { requestPath: '/x', maxChildren: 3 })).toThrow(
      expect.objectContaining({ code: 'LISTING_TOO_LARGE' }),
    );
  });

  it('ignores a response that lies outside the connection’s path prefix', () => {
    const xml = `<D:multistatus xmlns:D="DAV:">
<D:response><D:href>/dav/x/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>
<D:response><D:href>/elsewhere/x/leak.txt</D:href><D:propstat><D:prop><D:resourcetype/></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>
</D:multistatus>`;
    const result = read(xml, { basePath: '/dav', requestPath: '/x' });
    expect(result.children).toEqual([]);
  });
});

describe('readMultistatus — a hostile server', () => {
  it('reads an XML entity bomb as no listing, at once and without growing memory', () => {
    // Ten layers of ten-fold entity expansion: 10^10 characters if it were
    // expanded. The reader belongs to a server a member named, and a worker
    // must not die of what that server says.
    let dtd = '<!ENTITY a0 "aaaaaaaaaa">';
    for (let layer = 1; layer <= 10; layer += 1) {
      dtd += `<!ENTITY a${layer} "${`&a${layer - 1};`.repeat(10)}">`;
    }
    const bomb = `<?xml version="1.0"?><!DOCTYPE m [${dtd}]><D:multistatus xmlns:D="DAV:"><D:response><D:href>/x/&a10;</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`;
    const started = Date.now();
    expect(() => read(bomb, { requestPath: '/x' })).toThrow(WebdavSourceError);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('reads a document nested twenty thousand levels deep as no listing', () => {
    const deep = `<D:multistatus xmlns:D="DAV:">${'<a>'.repeat(20_000)}${'</a>'.repeat(20_000)}</D:multistatus>`;
    expect(() => read(deep, { requestPath: '/x' })).toThrow(WebdavSourceError);
  });
});

describe('readMultistatus — an answer that fails the run instead of shortening the folder', () => {
  const folder = (href: string) =>
    `<D:response><D:href>${href}</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
  const file = (href: string, size = 1) =>
    `<D:response><D:href>${href}</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>${size}</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
  const refused = (href: string, status: string) =>
    `<D:response><D:href>${href}</D:href><D:status>HTTP/1.1 ${status}</D:status></D:response>`;
  const multistatus = (...rows: string[]) =>
    `<D:multistatus xmlns:D="DAV:">${rows.join('')}</D:multistatus>`;

  it.each([
    [
      'at the closing tag',
      (xml: string) => xml.replace('</D:multistatus>', ''),
    ],
    [
      'inside an entry',
      (xml: string) => xml.slice(0, xml.indexOf('b.txt') + 3),
    ],
    [
      'after the last complete entry',
      (xml: string) => xml.slice(0, xml.lastIndexOf('</D:multistatus>')),
    ],
  ])('fails on a listing cut short %s [WDSRC-R7]', (_, cut) => {
    const whole = multistatus(
      folder('/x/'),
      file('/x/a.txt'),
      file('/x/b.txt'),
      file('/x/c.txt'),
    );
    expect(read(whole, { requestPath: '/x' }).children).toHaveLength(3);
    expect(() => read(cut(whole), { requestPath: '/x' })).toThrow(
      expect.objectContaining({ code: 'SERVER_ERROR' }),
    );
  });

  it('reads a listing that ends in a newline, and one whose root is closed by `/>`', () => {
    const whole = `${multistatus(folder('/x/'), file('/x/a.txt'))}\n\n`;
    expect(read(whole, { requestPath: '/x' }).children).toHaveLength(1);
    // An empty root names no folder: that is the wrong address, not a cut.
    expect(() =>
      read('<D:multistatus xmlns:D="DAV:"/>', { requestPath: '/x' }),
    ).toThrow(expect.objectContaining({ code: 'NOT_WEBDAV' }));
  });

  it.each(['D:response', 'd:response', 'response'])(
    'refuses a document of more <%s> elements than a listing can hold, before it is read',
    (element) => {
      const rows = `<${element}/>`.repeat(30);
      const xml = `<multistatus xmlns="DAV:" xmlns:D="DAV:" xmlns:d="DAV:">${rows}</multistatus>`;
      expect(() => read(xml, { requestPath: '/x', maxChildren: 10 })).toThrow(
        expect.objectContaining({ code: 'LISTING_TOO_LARGE' }),
      );
    },
  );

  it('counts a response once, by its opening tag, so a folder at its limit with litter beside it is read', () => {
    const rows = [
      folder('/x/'),
      ...Array.from({ length: 10 }, (_, index) => file(`/x/f${index}.txt`)),
      ...Array.from({ length: 5 }, (_, index) =>
        file(`/x/@eaDir/thumb${index}`).replace('/x/@eaDir/', '/x/~$'),
      ),
    ];
    const result = read(multistatus(...rows), {
      requestPath: '/x',
      maxChildren: 10,
    });
    expect(result.children).toHaveLength(10);
  });

  it('leaves out an entry the server hides or says is gone', () => {
    const xml = multistatus(
      folder('/x/'),
      file('/x/ok.txt'),
      refused('/x/hidden.txt', '403 Forbidden'),
      refused('/x/gone.txt', '404 Not Found'),
      refused('/x/removed.txt', '410 Gone'),
    );
    expect(
      read(xml, { requestPath: '/x' }).children.map((entry) => entry.name),
    ).toEqual(['ok.txt']);
  });

  it.each(['500 Internal Server Error', '502 Bad Gateway', '423 Locked'])(
    'fails on an entry the server could not read (%s), since a folder without it would read as a deletion [WDSRC-R10]',
    (status) => {
      const xml = multistatus(
        folder('/x/'),
        file('/x/ok.txt'),
        refused('/x/broken.txt', status),
      );
      expect(() => read(xml, { requestPath: '/x' })).toThrow(
        expect.objectContaining({ code: 'SERVER_ERROR' }),
      );
    },
  );

  it('still skips litter the server could not read', () => {
    const xml = multistatus(
      folder('/x/'),
      file('/x/ok.txt'),
      refused('/x/@eaDir/', '500 Internal Server Error'),
      refused('/x/~$ok.docx', '500 Internal Server Error'),
    );
    expect(read(xml, { requestPath: '/x' }).children).toHaveLength(1);
  });

  it.each([
    ['403 Forbidden', 'FORBIDDEN'],
    ['404 Not Found', 'NOT_FOUND'],
    ['500 Internal Server Error', 'SERVER_ERROR'],
  ])(
    'names what is wrong when the folder asked for failed (%s)',
    (status, code) => {
      const xml = multistatus(refused('/x/', status), file('/x/ok.txt'));
      expect(() => read(xml, { requestPath: '/x' })).toThrow(
        expect.objectContaining({ code }),
      );
    },
  );

  it('fails on an entry it cannot tell a file from a folder for, and guesses by the slash only where there is one', () => {
    const undescribed = (href: string) =>
      `<D:response><D:href>${href}</D:href><D:propstat><D:prop><D:resourcetype/></D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat></D:response>`;
    // No property of it came back: "file" would drop a whole tree from the
    // listing if it were a folder.
    expect(() =>
      read(multistatus(folder('/x/'), undescribed('/x/maybe')), {
        requestPath: '/x',
      }),
    ).toThrow(expect.objectContaining({ code: 'SERVER_ERROR' }));
    const slashed = read(multistatus(folder('/x/'), undescribed('/x/sub/')), {
      requestPath: '/x',
    });
    expect(slashed.children[0]).toMatchObject({
      name: 'sub',
      isCollection: true,
    });
  });

  it('leaves out a name it cannot address, rather than refusing the whole folder', () => {
    const xml = multistatus(
      folder('/x/'),
      file('/x/fine.pdf'),
      file('/x/a%5Cb.pdf'),
      file('/x/also-fine.pdf'),
    );
    expect(
      read(xml, { requestPath: '/x' }).children.map((entry) => entry.name),
    ).toEqual(['fine.pdf', 'also-fine.pdf']);
  });
});

describe('readMultistatus — a base address with characters a URL writes encoded', () => {
  const answer = (...hrefs: string[]) =>
    `<D:multistatus xmlns:D="DAV:">${hrefs
      .map(
        (href, index) =>
          `<D:response><D:href>${href}</D:href><D:propstat><D:prop>${
            index === 0
              ? '<D:resourcetype><D:collection/></D:resourcetype>'
              : '<D:resourcetype/>'
          }</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`,
      )
      .join('')}</D:multistatus>`;

  it('meets a space and an umlaut in the base as the server writes them', () => {
    const xml = answer(
      '/Gemeinsame%20Dateien/B%C3%BCro/Docs/',
      '/Gemeinsame%20Dateien/B%C3%BCro/Docs/Offer%20%232.pdf',
    );
    const result = read(xml, {
      basePath: '/Gemeinsame%20Dateien/B%C3%BCro',
      requestPath: '/Docs',
    });
    expect(result.self.path).toBe('/Docs');
    expect(result.children.map((entry) => entry.path)).toEqual([
      '/Docs/Offer #2.pdf',
    ]);
  });

  it('meets the base across Unicode forms, and keeps the server spelling below it', () => {
    const decomposed = 'Büro'.normalize('NFD');
    const name = `Bericht ${decomposed}.pdf`;
    const xml = answer(
      `/${encodeURIComponent(decomposed)}/`,
      `/${encodeURIComponent(decomposed)}/${encodeURIComponent(name)}`,
    );
    const result = read(xml, {
      basePath: '/B%C3%BCro',
      requestPath: '/',
    });
    expect(result.children.map((entry) => entry.name)).toEqual([name]);
  });

  it('resolves a relative href against a folder whose name holds a "#" or a space', () => {
    const xml = answer('/dav/Z%C3%BCrich%20%233/', 'report%20one.pdf');
    const result = read(xml, {
      basePath: '/dav',
      requestPath: '/Zürich #3',
    });
    expect(result.children.map((entry) => entry.path)).toEqual([
      '/Zürich #3/report one.pdf',
    ]);
  });
});

describe('PROPFIND_IDS_BODY', () => {
  it('names the three properties a server may serve an id under, beside what a sync reads [WDSRC-R27]', () => {
    for (const prop of [
      'resourcetype',
      'getcontentlength',
      'getlastmodified',
      'getetag',
      'getcontenttype',
      'resource-id',
    ]) {
      expect(PROPFIND_IDS_BODY).toContain(`<d:${prop}/>`);
    }
    for (const prop of ['fileid', 'id']) {
      expect(PROPFIND_IDS_BODY).toContain(`<oc:${prop}/>`);
    }
    expect(PROPFIND_IDS_BODY).toContain('xmlns:oc="http://owncloud.org/ns"');
    expect(PROPFIND_IDS_BODY).not.toContain('allprop');
  });

  it('is not what a sync sends [WDSRC-R29]', () => {
    expect(PROPFIND_BODY).not.toContain('owncloud');
    expect(PROPFIND_BODY).not.toContain('fileid');
    expect(PROPFIND_BODY).not.toContain('resource-id');
  });
});

describe('readMultistatus — the stable id a server serves', () => {
  /** A folder `/x` holding one subfolder `/x/sub`, whose properties are the
   * given XML; the namespaces a server may use are declared on the root. */
  const withProps = (props: string, parentProps = '') =>
    `<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:ns0="http://owncloud.org/ns">
<d:response><d:href>/x/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype>${parentProps}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
<d:response><d:href>/x/sub/</d:href>${props}</d:response>
</d:multistatus>`;
  const ok = (prop: string) =>
    `<d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype>${prop}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>`;
  const missing = (prop: string) =>
    `<d:propstat><d:prop>${prop}</d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat>`;
  const idOf = (props: string) =>
    read(withProps(props), { requestPath: '/x' }).children[0]?.fileId;

  it.each([
    ['oc:fileid', '<oc:fileid>1234</oc:fileid>', 'oc-fileid:1234'],
    [
      'DAV:resource-id, whose value is an href',
      '<d:resource-id><d:href>urn:uuid:f81d4fae-7dec-11d0-a765-00a0c91e6bf6</d:href></d:resource-id>',
      'resource-id:urn:uuid:f81d4fae-7dec-11d0-a765-00a0c91e6bf6',
    ],
    ['oc:id', '<oc:id>00000042ocabcdefgh</oc:id>', 'oc-id:00000042ocabcdefgh'],
  ])(
    'reads the id a server serves as %s, under its source [WDSRC-R27]',
    (_, prop, expected) => {
      expect(idOf(ok(prop))).toBe(expected);
    },
  );

  it('prefers oc:fileid to DAV:resource-id to oc:id [WDSRC-R27]', () => {
    const resourceId =
      '<d:resource-id><d:href>urn:uuid:aaaa</d:href></d:resource-id>';
    expect(
      idOf(ok(`<oc:id>x</oc:id>${resourceId}<oc:fileid>7</oc:fileid>`)),
    ).toBe('oc-fileid:7');
    expect(idOf(ok(`<oc:id>x</oc:id>${resourceId}`))).toBe(
      'resource-id:urn:uuid:aaaa',
    );
    expect(idOf(ok('<oc:id>x</oc:id>'))).toBe('oc-id:x');
  });

  it('takes the next property when a better one holds nothing usable [WDSRC-R27]', () => {
    expect(idOf(ok('<oc:fileid/><d:resource-id/><oc:id>00ab</oc:id>'))).toBe(
      'oc-id:00ab',
    );
    expect(
      idOf(
        ok(
          `<oc:fileid>${'9'.repeat(201)}</oc:fileid><d:resource-id><d:href>urn:uuid:bb</d:href></d:resource-id>`,
        ),
      ),
    ).toBe('resource-id:urn:uuid:bb');
  });

  it('reads the id whichever prefix the server writes the namespace with [WDSRC-R27]', () => {
    expect(idOf(ok('<ns0:fileid>55</ns0:fileid>'))).toBe('oc-fileid:55');
    const defaultNamespace = `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/x/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response><d:response><d:href>/x/sub/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype><fileid xmlns="http://owncloud.org/ns">56</fileid></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;
    expect(
      read(defaultNamespace, { requestPath: '/x' }).children[0]?.fileId,
    ).toBe('oc-fileid:56');
  });

  it('reads the id of the folder asked for too [WDSRC-R27]', () => {
    const result = read(
      withProps(ok('<oc:fileid>2</oc:fileid>'), '<oc:fileid>1</oc:fileid>'),
      { requestPath: '/x' },
    );
    expect(result.self.fileId).toBe('oc-fileid:1');
    expect(result.children[0]?.fileId).toBe('oc-fileid:2');
  });

  it('reads the id from a second 200 group, whichever group holds the resource type [WDSRC-R27]', () => {
    const group = (prop: string) =>
      `<d:propstat><d:prop>${prop}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>`;
    const type = group('<d:resourcetype><d:collection/></d:resourcetype>');
    const id = group('<oc:fileid>77</oc:fileid>');
    for (const props of [
      type + id,
      id + type,
      type + missing('<oc:id/>') + id,
    ]) {
      const entry = read(withProps(props), { requestPath: '/x' }).children[0];
      expect(entry?.fileId).toBe('oc-fileid:77');
      expect(entry?.isCollection).toBe(true);
    }
  });

  it('reads no id from a property the server answered 404 for, whatever it holds [WDSRC-R27]', () => {
    expect(
      idOf(ok('') + missing('<oc:fileid/><d:resource-id/><oc:id/>')),
    ).toBeUndefined();
    // A server that puts a value in the 404 group has told us it has none.
    expect(
      idOf(ok('') + missing('<oc:fileid>1234</oc:fileid>')),
    ).toBeUndefined();
  });

  it('reads no id from a server that serves none, and an entry then has no id key at all [WDSRC-R27]', () => {
    const result = read(APACHE, { requestPath: '/Shared/Contracts' });
    for (const entry of [result.self, ...result.children]) {
      expect(entry).not.toHaveProperty('fileId');
    }
  });

  it.each([
    ['empty', '<oc:fileid></oc:fileid>'],
    ['blank', '<oc:fileid>   </oc:fileid>'],
    ['with a tab in it', '<oc:fileid>12\t34</oc:fileid>'],
    ['with a control character in it', '<oc:fileid>12\u008534</oc:fileid>'],
    ['of 201 characters', `<oc:fileid>${'1'.repeat(201)}</oc:fileid>`],
    [
      'of 67 colons, which a key writes as 201 characters',
      `<oc:fileid>${':'.repeat(67)}</oc:fileid>`,
    ],
    [
      'of 23 characters of 3 bytes, which a key writes as 207',
      `<oc:fileid>${'\u65e5'.repeat(23)}</oc:fileid>`,
    ],
    ['with a lone surrogate in it', '<oc:fileid>12\ud83434</oc:fileid>'],
    ['written twice', '<oc:fileid>1</oc:fileid><oc:fileid>2</oc:fileid>'],
    [
      'an href that holds nothing',
      '<d:resource-id><d:href> </d:href></d:resource-id>',
    ],
  ])('reads a value that is %s as no id [WDSRC-R27]', (_, prop) => {
    expect(idOf(ok(prop))).toBeUndefined();
  });

  it('keeps a value of 200 characters, trimmed and composed [WDSRC-R27]', () => {
    expect(idOf(ok(`<oc:fileid>${'1'.repeat(200)}</oc:fileid>`))).toBe(
      `oc-fileid:${'1'.repeat(200)}`,
    );
    // Counted as a key writes it: 66 colons are 198 characters, 22 characters
    // of 3 bytes are 198 too.
    expect(idOf(ok(`<oc:fileid>${':'.repeat(66)}</oc:fileid>`))).toBe(
      `oc-fileid:${':'.repeat(66)}`,
    );
    expect(idOf(ok(`<oc:fileid>${'\u65e5'.repeat(22)}</oc:fileid>`))).toBe(
      `oc-fileid:${'\u65e5'.repeat(22)}`,
    );
    expect(idOf(ok('<oc:fileid>\n  12 34 \n</oc:fileid>'))).toBe(
      'oc-fileid:12 34',
    );
    // An id written decomposed is the same id as one written composed.
    expect(idOf(ok('<oc:fileid>e\u0301</oc:fileid>'))).toBe('oc-fileid:\u00e9');
  });

  it('still refuses an entity bomb, a cut listing and too many entries when the ids are in it [WDSRC-R6]', () => {
    let dtd = '<!ENTITY a0 "aaaaaaaaaa">';
    for (let layer = 1; layer <= 10; layer += 1) {
      dtd += `<!ENTITY a${layer} "${`&a${layer - 1};`.repeat(10)}">`;
    }
    const bomb = `<?xml version="1.0"?><!DOCTYPE m [${dtd}]><d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:response><d:href>/x/&a10;</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype><oc:fileid>&a10;</oc:fileid></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;
    expect(() => read(bomb, { requestPath: '/x' })).toThrow(WebdavSourceError);
    const whole = withProps(ok('<oc:fileid>1</oc:fileid>'));
    expect(() =>
      read(whole.replace('</d:multistatus>', ''), { requestPath: '/x' }),
    ).toThrow(expect.objectContaining({ code: 'SERVER_ERROR' }));
    expect(() => read(whole, { requestPath: '/x', maxChildren: 0 })).toThrow(
      expect.objectContaining({ code: 'LISTING_TOO_LARGE' }),
    );
  });
});

describe('readMultistatus — a listing cut at the bound instead of refused', () => {
  const folder = (href: string) =>
    `<D:response><D:href>${href}</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
  const listing = (count: number) =>
    `<D:multistatus xmlns:D="DAV:">${folder('/x/')}${Array.from(
      { length: count },
      (_, index) => folder(`/x/f${index}/`),
    ).join('')}</D:multistatus>`;

  it('keeps the first entries and says it cut, only when asked to cut [WDSRC-R7]', () => {
    const cut = read(listing(5), {
      requestPath: '/x',
      maxChildren: 3,
      truncate: true,
    });
    expect(cut.children.map((entry) => entry.name)).toEqual(['f0', 'f1', 'f2']);
    expect(cut.truncated).toBe(true);
    expect(() =>
      read(listing(5), { requestPath: '/x', maxChildren: 3 }),
    ).toThrow(expect.objectContaining({ code: 'LISTING_TOO_LARGE' }));
  });

  it('says nothing of a cut for a listing that fits [WDSRC-R7]', () => {
    for (const truncate of [true, false]) {
      const whole = read(listing(3), {
        requestPath: '/x',
        maxChildren: 3,
        truncate,
      });
      expect(whole.children).toHaveLength(3);
      expect(whole).not.toHaveProperty('truncated');
    }
  });
});

describe('isIgnoredName', () => {
  it.each([
    '@eaDir',
    '#recycle',
    '#snapshot',
    '.DS_Store',
    'Thumbs.db',
    'desktop.ini',
    '$RECYCLE.BIN',
    '~$Budget.xlsx',
    '._Budget.xlsx',
    '.~lock.report.odt#',
    'upload.tmp',
    'video.mp4.part',
  ])('knows %s for litter', (name) => {
    expect(isIgnoredName(name)).toBe(true);
  });

  it.each(['Budget.xlsx', 'report.pdf', 'tmp', '.gitignore', 'Eigene Dateien'])(
    'keeps %s',
    (name) => {
      expect(isIgnoredName(name)).toBe(false);
    },
  );
});
