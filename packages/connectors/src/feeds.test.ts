import { describe, expect, test } from "bun:test";
import { micromark } from "micromark";
import {
  discoverFeedUrlsFromHtml,
  escapePlainTextAsLiteralMarkdown,
  looksLikeHtmlFragment,
  normalizeCommonMarkReferenceImages,
  parseFeedDocument,
  parseOpmlDocument,
  scanCommonMarkImageOccurrences,
} from "./feeds";

describe("B23 RSS 2.0, Atom 1.0, feed discovery, and OPML 2.0 parsers", () => {
  test("parses RSS 2.0 full content and summary-only entries deterministically [prop:b23-feed-parse-ssrf]", () => {
    const longWords = Array.from({ length: 95 }, (_, idx) => `word${idx}`).join(
      " ",
    );
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
        <channel>
          <title>Commonplace Journal</title>
          <link>https://journal.example.com</link>
          <item>
            <title>Deep Essay</title>
            <link>/essays/deep</link>
            <guid>urn:essay:deep</guid>
            <dc:creator>Ada Lovelace</dc:creator>
            <pubDate>Mon, 01 Dec 2026 10:00:00 GMT</pubDate>
            <content:encoded><![CDATA[<p>${longWords}</p><script>alert(1)</script>]]></content:encoded>
          </item>
          <item>
            <title>Short Summary</title>
            <link>https://journal.example.com/essays/short</link>
            <guid>urn:essay:short</guid>
            <description><![CDATA[<p>A brief teaser paragraph.</p>]]></description>
          </item>
          <item>
            <title>Duplicate Deep Essay</title>
            <link>/essays/deep</link>
            <guid>urn:essay:deep</guid>
            <description>Dup</description>
          </item>
        </channel>
      </rss>`;

    const parsed = parseFeedDocument(
      rss,
      "https://journal.example.com/rss.xml",
    );
    expect(parsed.format).toBe("rss");
    expect(parsed.title).toBe("Commonplace Journal");
    expect(parsed.siteUrl).toBe("https://journal.example.com/");
    expect(parsed.entries).toHaveLength(2);

    const [first, second] = parsed.entries;
    expect(first?.entryKey).toBe("urn:essay:deep");
    expect(first?.url).toBe("https://journal.example.com/essays/deep");
    expect(first?.author).toBe("Ada Lovelace");
    expect(first?.markdownBody).not.toContain("alert(1)");
    expect(first?.needsFullFetch).toBe(false);

    expect(second?.entryKey).toBe("urn:essay:short");
    expect(second?.needsFullFetch).toBe(true);
  });

  test("parses Atom 1.0 entries and discovers alternate feed links from HTML", () => {
    const atom = `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Systems Notes</title>
        <link rel="self" href="https://sys.example.com/atom.xml"/>
        <link rel="alternate" href="https://sys.example.com/"/>
        <author><name>Grace Hopper</name></author>
        <entry>
          <id>tag:sys.example.com,2026:1</id>
          <title>Compilers</title>
          <link rel="alternate" href="/posts/compilers"/>
          <updated>2026-12-01T12:00:00Z</updated>
          <summary type="html">&lt;p&gt;Summary text.&lt;/p&gt;</summary>
        </entry>
      </feed>`;

    const parsed = parseFeedDocument(atom, "https://sys.example.com/atom.xml");
    expect(parsed.format).toBe("atom");
    expect(parsed.title).toBe("Systems Notes");
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.entries[0]).toMatchObject({
      entryKey: "tag:sys.example.com,2026:1",
      title: "Compilers",
      url: "https://sys.example.com/posts/compilers",
      author: "Grace Hopper",
      needsFullFetch: true,
    });

    const html = `<!doctype html><html><head>
      <link rel="alternate" type="application/rss+xml" title="Main RSS" href="/rss.xml">
      <link rel="alternate" type="application/atom+xml" title="Atom" href="https://sys.example.com/atom.xml">
      <link rel="alternate" type="application/rss+xml" href="javascript:alert(1)">
      <link rel="stylesheet" href="/style.css">
    </head><body>Hello</body></html>`;

    expect(
      discoverFeedUrlsFromHtml(html, "https://sys.example.com/blog"),
    ).toEqual([
      {
        url: "https://sys.example.com/rss.xml",
        title: "Main RSS",
        type: "rss",
      },
      {
        url: "https://sys.example.com/atom.xml",
        title: "Atom",
        type: "atom",
      },
    ]);
  });

  test("parses nested OPML 2.0 feeds, deduplicates URLs, and skips non-http schemes", () => {
    const opml = `<?xml version="1.0" encoding="UTF-8"?>
      <opml version="2.0">
        <head><title>Subscriptions</title></head>
        <body>
          <outline text="Engineering">
            <outline text="Blog A" xmlUrl="https://a.example.com/feed.xml" htmlUrl="https://a.example.com"/>
            <outline text="Blog A Dup" xmlUrl="https://a.example.com/feed.xml"/>
            <outline text="Bad Scheme" xmlUrl="file:///etc/passwd"/>
          </outline>
          <outline title="Direct Feed" xmlUrl="https://b.example.com/atom.xml"/>
        </body>
      </opml>`;

    const feeds = parseOpmlDocument(opml);
    expect(feeds).toEqual([
      {
        xmlUrl: "https://a.example.com/feed.xml",
        title: "Blog A",
        htmlUrl: "https://a.example.com/",
        folder: "Engineering",
      },
      {
        xmlUrl: "https://b.example.com/atom.xml",
        title: "Direct Feed",
        htmlUrl: null,
        folder: null,
      },
    ]);
  });

  test("preserves fenced code blocks and tables when converting full-content HTML feeds", () => {
    const prose = Array.from({ length: 85 }, (_, idx) => `term${idx}`).join(
      " ",
    );
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
        <channel>
          <title>Engineering Notes</title>
          <link>https://eng.example.com</link>
          <item>
            <title>Code and Benchmarks</title>
            <link>https://eng.example.com/code</link>
            <guid>urn:eng:code</guid>
            <content:encoded><![CDATA[
              <p>${prose}</p>
              <pre><code>function add(a, b) {\n  return a + b;\n}</code></pre>
              <table>
                <thead><tr><th>Metric</th><th>Value</th></tr></thead>
                <tbody><tr><td>Latency</td><td>12ms</td></tr></tbody>
              </table>
            ]]></content:encoded>
          </item>
        </channel>
      </rss>`;

    const parsed = parseFeedDocument(rss, "https://eng.example.com/rss.xml");
    expect(parsed.entries).toHaveLength(1);
    const entry = parsed.entries[0];
    expect(entry?.needsFullFetch).toBe(false);
    expect(entry?.markdownBody).toContain("```");
    expect(entry?.markdownBody).toContain("function add(a, b) {");
    expect(entry?.markdownBody).toContain("return a + b;");
    expect(entry?.markdownBody).toContain("| Metric | Value |");
    expect(entry?.markdownBody).toContain("| Latency | 12ms |");
  });

  test("parses namespace-prefixed Atom 1.0 feeds and rejects non-Atom prefixed feed roots", () => {
    const prefixedAtom = `<?xml version="1.0" encoding="UTF-8"?>
      <atom:feed xmlns:atom="http://www.w3.org/2005/Atom">
        <atom:title>Prefixed Atom Journal</atom:title>
        <atom:link rel="alternate" href="https://prefixed.example.com/" />
        <atom:author><atom:name>Barbara Liskov</atom:name></atom:author>
        <atom:entry>
          <atom:id>urn:prefixed:1</atom:id>
          <atom:title>Data Abstraction</atom:title>
          <atom:link rel="alternate" href="/posts/abstraction" />
          <atom:published>2026-12-01T14:00:00Z</atom:published>
          <atom:summary>Prefixed Atom summary.</atom:summary>
        </atom:entry>
      </atom:feed>`;

    const parsed = parseFeedDocument(
      prefixedAtom,
      "https://prefixed.example.com/atom.xml",
    );
    expect(parsed.format).toBe("atom");
    expect(parsed.title).toBe("Prefixed Atom Journal");
    expect(parsed.siteUrl).toBe("https://prefixed.example.com/");
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.entries[0]).toMatchObject({
      entryKey: "urn:prefixed:1",
      title: "Data Abstraction",
      url: "https://prefixed.example.com/posts/abstraction",
      author: "Barbara Liskov",
      needsFullFetch: true,
    });

    const foreignFeed = `<?xml version="1.0" encoding="UTF-8"?>
      <other:feed xmlns:other="https://other.example.com/ns">
        <other:title>Not Atom</other:title>
      </other:feed>`;
    expect(() =>
      parseFeedDocument(foreignFeed, "https://other.example.com/feed.xml"),
    ).toThrow(/Unsupported feed root element/);
  });

  test("resolves Atom links against inherited and overridden xml:base values", () => {
    const atomWithBase = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom" xml:base="https://example.com/articles/">
        <title>XML Base Journal</title>
        <link rel="alternate" href="index.html" />
        <entry>
          <id>urn:xmlbase:1</id>
          <title>Inherited Feed Base</title>
          <link rel="alternate" href="post-1" />
          <summary>Uses feed xml:base.</summary>
        </entry>
        <entry xml:base="2026/">
          <id>urn:xmlbase:2</id>
          <title>Overridden Entry And Link Base</title>
          <link rel="alternate" xml:base="dec/" href="post-2" />
          <summary>Uses entry and link xml:base.</summary>
        </entry>
      </feed>`;

    const parsed = parseFeedDocument(
      atomWithBase,
      "https://example.com/atom.xml",
    );
    expect(parsed.siteUrl).toBe("https://example.com/articles/index.html");
    expect(parsed.entries).toHaveLength(2);
    expect(parsed.entries[0]?.url).toBe("https://example.com/articles/post-1");
    expect(parsed.entries[1]?.url).toBe(
      "https://example.com/articles/2026/dec/post-2",
    );
  });

  test("hashes long entry GUIDs and fallback URLs beyond 512 chars without colliding", () => {
    const sharedPrefix = `https://long.example.com/posts/${"a".repeat(500)}?article=`;
    const rssWithLongUrls = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Long URL Feed</title>
          <link>https://long.example.com/</link>
          <item>
            <title>Long Post One</title>
            <link>${sharedPrefix}1</link>
            <description>First long URL entry.</description>
          </item>
          <item>
            <title>Long Post Two</title>
            <link>${sharedPrefix}2</link>
            <description>Second long URL entry.</description>
          </item>
        </channel>
      </rss>`;

    const rssParsed = parseFeedDocument(
      rssWithLongUrls,
      "https://long.example.com/rss.xml",
    );
    expect(rssParsed.entries).toHaveLength(2);
    expect(rssParsed.entries[0]?.entryKey).not.toBe(
      rssParsed.entries[1]?.entryKey,
    );

    const longGuidPrefix = `urn:example:${"g".repeat(515)}:`;
    const atomWithLongIds = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Long ID Atom</title>
        <entry>
          <id>${longGuidPrefix}alpha</id>
          <title>Alpha</title>
          <summary>First long GUID.</summary>
        </entry>
        <entry>
          <id>${longGuidPrefix}beta</id>
          <title>Beta</title>
          <summary>Second long GUID.</summary>
        </entry>
      </feed>`;

    const atomParsed = parseFeedDocument(
      atomWithLongIds,
      "https://long.example.com/atom.xml",
    );
    expect(atomParsed.entries).toHaveLength(2);
    expect(atomParsed.entries[0]?.entryKey).not.toBe(
      atomParsed.entries[1]?.entryKey,
    );
  });

  test("preserves Atom type=text angle brackets verbatim while converting type=html", () => {
    const filler = Array.from({ length: 85 }, (_, i) => `term${i}`).join(" ");
    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Type Systems Blog</title>
        <entry>
          <id>urn:types:text</id>
          <title>Generics in Plain Text</title>
          <link rel="alternate" href="https://types.example.com/generics" />
          <content type="text">Use List&lt;Widget&gt; and Map&lt;String, Node&gt; carefully. ${filler}</content>
        </entry>
        <entry>
          <id>urn:types:html</id>
          <title>HTML Entry</title>
          <link rel="alternate" href="https://types.example.com/html" />
          <content type="html">&lt;h2&gt;Overview&lt;/h2&gt;&lt;p&gt;${filler}&lt;/p&gt;</content>
        </entry>
      </feed>`;

    const parsed = parseFeedDocument(
      atom,
      "https://types.example.com/atom.xml",
    );
    expect(parsed.entries).toHaveLength(2);
    expect(parsed.entries[0]?.markdownBody).toContain("List<Widget>");
    expect(parsed.entries[0]?.markdownBody).toContain("Map<String, Node>");
    expect(parsed.entries[0]?.needsFullFetch).toBe(false);
    expect(parsed.entries[1]?.markdownBody).toContain("## Overview");
  });

  test("preserves safe absolute and relative inline links while stripping unsafe href schemes", () => {
    const filler = Array.from({ length: 85 }, (_, i) => `word${i}`).join(" ");
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
        <channel>
          <title>Linked Journal</title>
          <link>https://linked.example.com/</link>
          <item>
            <title>Hyperlinked Essay</title>
            <link>https://linked.example.com/essays/1</link>
            <guid>urn:linked:1</guid>
            <content:encoded><![CDATA[
              <p>Read the <a href="https://spec.example.com/rfc">specification</a> and <a href="/notes/two">follow-up note</a>.</p>
              <ul>
                <li>Ignore <a href="javascript:alert(1)">unsafe link</a> destination.</li>
              </ul>
              <p>${filler}</p>
            ]]></content:encoded>
          </item>
        </channel>
      </rss>`;

    const parsed = parseFeedDocument(rss, "https://linked.example.com/rss.xml");
    expect(parsed.entries).toHaveLength(1);
    const body = parsed.entries[0]?.markdownBody ?? "";
    expect(body).toContain("[specification](https://spec.example.com/rfc)");
    expect(body).toContain(
      "[follow-up note](https://linked.example.com/notes/two)",
    );
    expect(body).toContain("unsafe link");
    expect(body).not.toContain("javascript:");
    expect(parsed.entries[0]?.needsFullFetch).toBe(false);
  });

  test("preserves safe standalone and inline images while dropping tracking pixels and unsafe image schemes", () => {
    const filler = Array.from({ length: 85 }, (_, i) => `word${i}`).join(" ");
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
        <channel>
          <title>Visual Journal</title>
          <link>https://visual.example.com/</link>
          <item>
            <title>Architecture Walkthrough</title>
            <link>https://visual.example.com/posts/arch</link>
            <guid>urn:visual:1</guid>
            <content:encoded><![CDATA[
              <figure>
                <img src="/images/diagram.png" alt="System Diagram" />
                <figcaption>Core pipeline layout</figcaption>
              </figure>
              <p>Inline chart: <img src="https://cdn.example.com/chart.png" alt="Latency Chart" /> and <img src="javascript:alert(1)" alt="Bad" />.</p>
              <img width="1" height="1" src="https://track.example.com/pixel.gif" alt="pixel" />
              <p>${filler}</p>
            ]]></content:encoded>
          </item>
        </channel>
      </rss>`;

    const parsed = parseFeedDocument(rss, "https://visual.example.com/rss.xml");
    expect(parsed.entries).toHaveLength(1);
    const body = parsed.entries[0]?.markdownBody ?? "";
    expect(body).toContain(
      "![System Diagram](https://visual.example.com/images/diagram.png)",
    );
    expect(body).toContain("Core pipeline layout");
    expect(body).toContain(
      "![Latency Chart](https://cdn.example.com/chart.png)",
    );
    expect(body).not.toContain("track.example.com");
    expect(body).not.toContain("javascript:");
    expect(parsed.entries[0]?.needsFullFetch).toBe(false);
  });

  test("extracts RSS media:content, media:thumbnail, and image enclosures without duplicating inline images [criterion:B07-SOURCES-1]", () => {
    const filler = Array.from({ length: 85 }, (_, i) => `word${i}`).join(" ");
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/" xmlns:content="http://purl.org/rss/1.0/modules/content/">
        <channel>
          <title>Media Feed</title>
          <link>https://media.example.com/</link>
          <item>
            <title>Visual Dispatch</title>
            <link>https://media.example.com/posts/1</link>
            <guid>urn:media:1</guid>
            <media:content url="https://cdn.example.com/banner.jpg" medium="image" type="image/jpeg" />
            <media:thumbnail url="https://cdn.example.com/thumb.png" />
            <enclosure url="https://cdn.example.com/audio.mp3" type="audio/mpeg" length="1234" />
            <enclosure url="/images/enclosure-cover.webp" type="image/webp" length="5678" />
            <content:encoded><![CDATA[
              <p>Already includes <img src="https://cdn.example.com/thumb.png" alt="Thumb" /> inline.</p>
              <p>${filler}</p>
            ]]></content:encoded>
          </item>
        </channel>
      </rss>`;

    const parsed = parseFeedDocument(rss, "https://media.example.com/rss.xml");
    const body = parsed.entries[0]?.markdownBody ?? "";
    expect(body).toContain("![](https://cdn.example.com/banner.jpg)");
    expect(body).toContain(
      "![](https://media.example.com/images/enclosure-cover.webp)",
    );
    expect(body).not.toContain("audio.mp3");
    const thumbMatches = body.match(/https:\/\/cdn\.example\.com\/thumb\.png/g);
    expect(thumbMatches).toHaveLength(1);
  });

  test("extracts nested media:group image elements and Atom rel=enclosure image links", () => {
    const filler = Array.from({ length: 85 }, (_, i) => `word${i}`).join(" ");
    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/">
        <title>Visual Atom Feed</title>
        <entry>
          <id>urn:atom:visual:1</id>
          <title>Atom With Media Group and Enclosure</title>
          <link rel="alternate" href="https://atom.example.com/posts/1" />
          <link rel="enclosure" type="image/jpeg" href="https://cdn.example.com/atom-cover.jpg" />
          <link rel="enclosure" type="audio/mpeg" href="https://cdn.example.com/podcast.mp3" />
          <media:group>
            <media:content url="https://cdn.example.com/group-hero.png" medium="image" type="image/png" />
            <media:thumbnail url="https://cdn.example.com/group-thumb.webp" />
          </media:group>
          <content type="html"><![CDATA[<p>${filler}</p>]]></content>
        </entry>
      </feed>`;

    const parsed = parseFeedDocument(atom, "https://atom.example.com/feed.xml");
    const body = parsed.entries[0]?.markdownBody ?? "";
    expect(body).toContain("![](https://cdn.example.com/atom-cover.jpg)");
    expect(body).toContain("![](https://cdn.example.com/group-hero.png)");
    expect(body).toContain("![](https://cdn.example.com/group-thumb.webp)");
    expect(body).not.toContain("podcast.mp3");
  });

  test("preserves commas inside srcset candidate URLs in RSS HTML without resolving broken fragments", () => {
    const filler = Array.from({ length: 85 }, (_, i) => `word${i}`).join(" ");
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
        <channel>
          <title>Cloudinary Feed</title>
          <link>https://blog.example.com/</link>
          <item>
            <title>Transform URL</title>
            <link>https://blog.example.com/posts/transform</link>
            <guid>urn:cloudinary:1</guid>
            <content:encoded><![CDATA[
              <p><img src="https://blog.example.com/fallback.jpg" srcset="https://res.cloudinary.com/demo/image/upload/w_500,h_500/sample.jpg 2x" alt="Hero" /></p>
              <p>${filler}</p>
            ]]></content:encoded>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(rss, "https://blog.example.com/rss.xml");
    const body = parsed.entries[0]?.markdownBody ?? "";
    expect(body).toContain(
      "![Hero](https://res.cloudinary.com/demo/image/upload/w_500,h_500/sample.jpg)",
    );
    expect(body).not.toContain("https://blog.example.com/posts/h_500");
  });

  test("computes feed wordCount and needsFullFetch before prepending media:thumbnail images", () => {
    const teaser79 = Array.from({ length: 79 }, (_, i) => `word${i}`).join(" ");
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/" xmlns:content="http://purl.org/rss/1.0/modules/content/">
        <channel>
          <title>Teaser Feed</title>
          <link>https://teaser.example.com/</link>
          <item>
            <title>Short Teaser</title>
            <link>https://teaser.example.com/posts/short</link>
            <guid>urn:teaser:1</guid>
            <media:thumbnail url="https://cdn.example.com/thumb.jpg" />
            <content:encoded><![CDATA[<p>${teaser79}</p>]]></content:encoded>
          </item>
        </channel>
      </rss>`;
    const parsedRss = parseFeedDocument(
      rss,
      "https://teaser.example.com/rss.xml",
    );
    expect(parsedRss.entries[0]?.wordCount).toBe(79);
    expect(parsedRss.entries[0]?.needsFullFetch).toBe(true);
    expect(parsedRss.entries[0]?.markdownBody).toContain(
      "![](https://cdn.example.com/thumb.jpg)",
    );

    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/">
        <title>Atom Teaser Feed</title>
        <entry>
          <id>urn:atom:teaser:1</id>
          <title>Atom Short Teaser</title>
          <link rel="alternate" href="https://teaser.example.com/atom/short" />
          <media:thumbnail url="https://cdn.example.com/atom-thumb.jpg" />
          <content type="html"><![CDATA[<p>${teaser79}</p>]]></content>
        </entry>
      </feed>`;
    const parsedAtom = parseFeedDocument(
      atom,
      "https://teaser.example.com/atom.xml",
    );
    expect(parsedAtom.entries[0]?.wordCount).toBe(79);
    expect(parsedAtom.entries[0]?.needsFullFetch).toBe(true);
    expect(parsedAtom.entries[0]?.markdownBody).toContain(
      "![](https://cdn.example.com/atom-thumb.jpg)",
    );
  });

  test("prepends RSS media:content image even when the entry links to the same image URL as a hyperlink", () => {
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">
        <channel>
          <title>Link Plus Media Feed</title>
          <link>https://example.com/</link>
          <item>
            <title>Linked Image Post</title>
            <link>https://example.com/posts/linked-image</link>
            <guid>urn:linked-image:1</guid>
            <media:content medium="image" url="https://example.com/image.png" />
            <description><![CDATA[<p>View the <a href="https://example.com/image.png">full resolution PNG</a>.</p>]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(rss, "https://example.com/rss.xml");
    expect(parsed.entries[0]?.markdownBody).toContain(
      "![](https://example.com/image.png)",
    );
  });

  test("resolves relative xml:base once for Atom feed media links and nested RSS media:group elements", () => {
    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom" xml:base="assets/">
        <title>Relative Base Atom</title>
        <entry>
          <id>urn:atom:relbase:1</id>
          <title>Relative Enclosure</title>
          <link rel="enclosure" type="image/png" href="cover.png" />
          <content type="html" xml:base="posts/">&lt;p&gt;Body text.&lt;/p&gt;</content>
        </entry>
      </feed>`;
    const parsedAtom = parseFeedDocument(atom, "https://example.com/feed.xml");
    const atomBody = parsedAtom.entries[0]?.markdownBody ?? "";
    expect(atomBody).toContain("![](https://example.com/assets/cover.png)");
    expect(atomBody).not.toContain("assets/assets/");
    expect(atomBody).not.toContain("/posts/cover.png");

    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">
        <channel>
          <title>Nested Base RSS</title>
          <link>https://example.com/</link>
          <item>
            <title>Nested Media Group</title>
            <link>https://example.com/posts/nested</link>
            <guid>urn:rss:relbase:1</guid>
            <media:group xml:base="figures/">
              <media:content medium="image" url="cover.png" />
            </media:group>
            <description>Summary text.</description>
          </item>
        </channel>
      </rss>`;
    const parsedRss = parseFeedDocument(rss, "https://example.com/feed.xml");
    const rssBody = parsedRss.entries[0]?.markdownBody ?? "";
    expect(rssBody).toContain("![](https://example.com/figures/cover.png)");
    expect(rssBody).not.toContain("figures/figures/");
  });

  test("ignores fenced markdown examples with info-string lines when deduplicating feed media images", () => {
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">
        <channel>
          <title>Fenced Example Feed</title>
          <link>https://example.com/</link>
          <item>
            <title>Fence Closing Rule</title>
            <link>https://example.com/posts/fenced</link>
            <guid>urn:fenced:1</guid>
            <media:content medium="image" url="https://cdn.example/figure.png" />
            <description><![CDATA[~~~
~~~ markdown
![example](https://cdn.example/figure.png)
~~~]]></description>
          </item>
          <item>
            <title>Backtick Info String Not A Fence</title>
            <link>https://example.com/posts/inline-ticks</link>
            <guid>urn:fenced:2</guid>
            <media:content medium="image" url="https://cdn.example/inline.png" />
            <description><![CDATA[\`\`\`code\`span ![real](https://cdn.example/inline.png)]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(rss, "https://example.com/rss.xml");
    const firstBody = parsed.entries[0]?.markdownBody ?? "";
    expect(firstBody.startsWith("![](https://cdn.example/figure.png)")).toBe(
      true,
    );
    const secondBody = parsed.entries[1]?.markdownBody ?? "";
    expect(secondBody.startsWith("![](https://cdn.example/inline.png)")).toBe(
      false,
    );
  });

  test("extracts custom-prefixed MRSS media elements and thumbnails nested inside media:content", () => {
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:m="http://search.yahoo.com/mrss/" xmlns:media="http://search.yahoo.com/mrss/">
        <channel>
          <title>MRSS Namespace Feed</title>
          <link>https://example.com/</link>
          <item>
            <title>Custom Prefix And Nested Thumbnail</title>
            <link>https://example.com/posts/mrss-ns</link>
            <guid>urn:mrss:ns:1</guid>
            <m:content medium="image" url="https://cdn.example/prefixed-hero.png" />
            <media:content medium="video" type="video/mp4" url="https://cdn.example/video.mp4">
              <media:thumbnail url="https://cdn.example/video-poster.jpg" />
            </media:content>
            <m:group xml:base="gallery/">
              <m:thumbnail url="group-poster.webp" />
            </m:group>
            <description>Watch the video.</description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(rss, "https://example.com/feed.xml");
    const body = parsed.entries[0]?.markdownBody ?? "";
    expect(body).toContain("![](https://cdn.example/prefixed-hero.png)");
    expect(body).toContain("![](https://cdn.example/video-poster.jpg)");
    expect(body).toContain(
      "![](https://example.com/gallery/group-poster.webp)",
    );
    expect(body).not.toContain("video.mp4");
  });

  test("does not let trailing literal backticks consume a fenced code block on the next line", () => {
    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/">
        <title>Backtick Fence Feed</title>
        <entry>
          <id>urn:atom:backticks:1</id>
          <title>Trailing Backticks Before Fence</title>
          <link rel="alternate" href="https://example.com/posts/backticks" />
          <media:thumbnail url="https://cdn.example/sample.png" />
          <content type="text/markdown">Paragraph ending with literal backticks \`\`\`
\`\`\`
![code-sample](https://cdn.example/sample.png)
\`\`\`

![real-visible](https://cdn.example/visible.png)</content>
        </entry>
      </feed>`;
    const parsed = parseFeedDocument(atom, "https://example.com/atom.xml");
    const body = parsed.entries[0]?.markdownBody ?? "";
    expect(body.startsWith("![](https://cdn.example/sample.png)")).toBe(true);
  });

  test("ignores foreign enclosure, foreign link, and case-mismatched MRSS namespace elements", () => {
    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom" xmlns:other="https://foreign.example/ns" xmlns:x="http://search.yahoo.com/MRSS/">
        <title>Strict Namespace Atom</title>
        <entry>
          <id>urn:atom:strictns:1</id>
          <title>Only Genuine Enclosure</title>
          <link rel="alternate" href="https://example.com/posts/strict" />
          <link rel="enclosure" type="image/png" href="https://cdn.example/genuine.png" />
          <other:enclosure type="image/png" url="https://cdn.example/foreign-enclosure.png" />
          <enclosure type="image/png" url="https://cdn.example/atom-ns-enclosure.png" />
          <other:link rel="enclosure" type="image/png" href="https://cdn.example/foreign-link.png" />
          <x:thumbnail url="https://cdn.example/wrong-case-mrss.png" />
          <summary>Body text.</summary>
        </entry>
      </feed>`;
    const parsedAtom = parseFeedDocument(atom, "https://example.com/atom.xml");
    const atomBody = parsedAtom.entries[0]?.markdownBody ?? "";
    expect(atomBody).toContain("![](https://cdn.example/genuine.png)");
    expect(atomBody).not.toContain("foreign-enclosure.png");
    expect(atomBody).not.toContain("atom-ns-enclosure.png");
    expect(atomBody).not.toContain("foreign-link.png");
    expect(atomBody).not.toContain("wrong-case-mrss.png");

    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:other="https://foreign.example/ns" xmlns:x="http://search.yahoo.com/MRSS/">
        <channel>
          <title>Strict Namespace RSS</title>
          <link>https://example.com/</link>
          <item>
            <title>RSS Strict NS</title>
            <link>https://example.com/posts/rss-strict</link>
            <guid>urn:rss:strictns:1</guid>
            <enclosure type="image/png" url="https://cdn.example/rss-genuine.png" />
            <other:enclosure type="image/png" url="https://cdn.example/rss-foreign-enclosure.png" />
            <enclosure xmlns="https://foreign.example/ns" type="image/png" url="https://cdn.example/rss-default-foreign-enclosure.png" />
            <other:link rel="enclosure" type="image/png" href="https://cdn.example/rss-foreign-link.png" />
            <x:thumbnail url="https://cdn.example/rss-wrong-case-mrss.png" />
            <description>Summary.</description>
          </item>
        </channel>
      </rss>`;
    const parsedRss = parseFeedDocument(rss, "https://example.com/rss.xml");
    const rssBody = parsedRss.entries[0]?.markdownBody ?? "";
    expect(rssBody).toContain("![](https://cdn.example/rss-genuine.png)");
    expect(rssBody).not.toContain("rss-foreign-enclosure.png");
    expect(rssBody).not.toContain("rss-default-foreign-enclosure.png");
    expect(rssBody).not.toContain("rss-foreign-link.png");
    expect(rssBody).not.toContain("rss-wrong-case-mrss.png");
  });

  test("matches CommonMark rules for blockquoted fences, code in image alt or title, next-line destinations, and lists after unmatched backticks", () => {
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">
        <channel>
          <title>CommonMark Edge Feed</title>
          <link>https://example.com/</link>
          <item>
            <title>Blockquoted Fence And Real Images</title>
            <link>https://example.com/posts/cm-edge</link>
            <guid>urn:cm:edge:1</guid>
            <media:thumbnail url="https://cdn.example/bq-sample.png" />
            <media:content medium="image" url="https://cdn.example/alt-bracket.png" />
            <media:content medium="image" url="https://cdn.example/title-code.png" />
            <media:content medium="image" url="https://cdn.example/nextline.png" />
            <media:content medium="image" url="https://cdn.example/list-img.png" />
            <description><![CDATA[> \`\`\`
> ![Sample](https://cdn.example/bq-sample.png)
> \`\`\`

![Array \`a[0]\` and \`]\`](https://cdn.example/alt-bracket.png)

![Chart](https://cdn.example/title-code.png "Title with \`code\`")

![Nextline](
  https://cdn.example/nextline.png
)

Intro with unmatched \`
- ![List Img](https://cdn.example/list-img.png)
- trailing \` tick]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(rss, "https://example.com/rss.xml");
    const body = parsed.entries[0]?.markdownBody ?? "";
    expect(body.startsWith("![](https://cdn.example/bq-sample.png)")).toBe(
      true,
    );
    expect(body).not.toContain("![](https://cdn.example/alt-bracket.png)");
    expect(body).not.toContain("![](https://cdn.example/title-code.png)");
    expect(body).not.toContain("![](https://cdn.example/nextline.png)");
    expect(body).not.toContain("![](https://cdn.example/list-img.png)");
  });

  test("does not treat Atom rel=enclosure image link as the entry page URL requiring full fetch", () => {
    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Photo Atom Feed</title>
        <entry>
          <id>urn:atom:photo:1</id>
          <title>Sunset Photo</title>
          <link rel="enclosure" type="image/png" href="https://cdn.example/sunset.png" />
          <summary>Golden hour over the ridge.</summary>
        </entry>
      </feed>`;
    const parsed = parseFeedDocument(atom, "https://example.com/atom.xml");
    const entry = parsed.entries[0];
    expect(entry?.url).toBeNull();
    expect(entry?.needsFullFetch).toBe(false);
    expect(entry?.markdownBody).toContain(
      "![](https://cdn.example/sunset.png)",
    );
  });

  test("ignores fenced examples inside list items and inner quoted fences when deduplicating Atom feed media", () => {
    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/">
        <title>List And Nested Fence Feed</title>
        <entry>
          <id>urn:atom:listfence:1</id>
          <title>List Fence</title>
          <link rel="alternate" href="https://example.com/posts/listfence" />
          <media:thumbnail url="https://cdn.example/list-sample.png" />
          <media:thumbnail url="https://cdn.example/bq-inner-sample.png" />
          <content type="text/markdown">- \`\`\`
  ![Sample](https://cdn.example/list-sample.png)
  \`\`\`

> \`\`\`
> > \`\`\`
> ![Quoted Sample](https://cdn.example/bq-inner-sample.png)
> \`\`\`

![Real After](https://cdn.example/real-after.png)</content>
        </entry>
      </feed>`;
    const parsed = parseFeedDocument(atom, "https://example.com/atom.xml");
    const body = parsed.entries[0]?.markdownBody ?? "";
    expect(body.startsWith("![](https://cdn.example/list-sample.png)")).toBe(
      true,
    );
    expect(body).toContain("![](https://cdn.example/bq-inner-sample.png)");
  });

  test("preserves Markdown autolinks, code spans, and paragraph breaks in RSS plain-text descriptions", () => {
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Plain Markdown RSS</title>
          <link>https://example.com</link>
          <item>
            <guid>urn:rss:autolink:1</guid>
            <title>Release Notes</title>
            <link>https://example.com/posts/release-notes</link>
            <description><![CDATA[Project link: <https://example.com/details>

Here is \`<p>hi</p>\`.

Next paragraph.]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(rss, "https://example.com/rss.xml");
    const body = parsed.entries[0]?.markdownBody ?? "";
    expect(body).toBe(
      "Project link: <https://example.com/details>\n\nHere is `<p>hi</p>`.\n\nNext paragraph.",
    );
  });

  test("matches CommonMark thematic break indented code and non-interrupting ordered list markers when deduplicating feed media", () => {
    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/">
        <title>CommonMark Edge Feed</title>
        <entry>
          <id>urn:atom:cm-edge:1</id>
          <title>HR Indented Code</title>
          <media:thumbnail url="https://cdn.example/after-hr-code.png" />
          <content type="text/markdown">- - -
    ![CodeFigure](https://cdn.example/after-hr-code.png)</content>
        </entry>
        <entry>
          <id>urn:atom:cm-edge:2</id>
          <title>Two Dot Continuation</title>
          <media:thumbnail url="https://cdn.example/after-two-dot.png" />
          <content type="text/markdown">Paragraph text.
2. \`\`\`
   ![VisibleFigure](https://cdn.example/after-two-dot.png)</content>
        </entry>
      </feed>`;
    const parsed = parseFeedDocument(atom, "https://example.com/atom.xml");
    const firstBody = parsed.entries[0]?.markdownBody ?? "";
    const secondBody = parsed.entries[1]?.markdownBody ?? "";
    expect(
      firstBody.startsWith("![](https://cdn.example/after-hr-code.png)"),
    ).toBe(true);
    expect(secondBody).not.toContain(
      "![](https://cdn.example/after-two-dot.png)",
    );
  });

  test("preserves literal HTML inside indented code blocks within RSS Markdown descriptions", () => {
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Indented Code RSS</title>
          <link>https://example.com</link>
          <item>
            <guid>urn:rss:indented-code:1</guid>
            <title>Code Sample</title>
            <link>https://example.com/posts/code-sample</link>
            <description><![CDATA[- Main text

      <div>Literal example</div>

- More narrative.]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(rss, "https://example.com/rss.xml");
    expect(parsed.entries[0]?.markdownBody).toBe(
      "- Main text\n\n      <div>Literal example</div>\n\n- More narrative.",
    );
  });

  test("preserves exact unencoded parentheses in signed Atom enclosure and RSS HTML image URLs", () => {
    const signedUrl =
      "https://cdn.example/figure(2026).png?signature=exact-request-target";
    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Signed Enclosure Feed</title>
        <entry>
          <id>urn:atom:signed:1</id>
          <title>Signed Enclosure Only</title>
          <link rel="enclosure" type="image/png" href="${signedUrl}" />
          <summary>Short.</summary>
        </entry>
        <entry>
          <id>urn:atom:signed:2</id>
          <title>Inline And Matching Enclosure</title>
          <link rel="enclosure" type="image/png" href="${signedUrl}" />
          <content type="html"><![CDATA[<p><img src="${signedUrl}" alt="Signed Chart" /></p>]]></content>
        </entry>
      </feed>`;
    const parsed = parseFeedDocument(atom, "https://example.com/atom.xml");
    const firstBody = parsed.entries[0]?.markdownBody ?? "";
    const secondBody = parsed.entries[1]?.markdownBody ?? "";
    expect(firstBody).not.toContain("%28");
    expect(firstBody).not.toContain("%29");
    expect(
      scanCommonMarkImageOccurrences(firstBody).map((occ) => occ.url),
    ).toEqual([signedUrl]);
    expect(
      scanCommonMarkImageOccurrences(secondBody).map((occ) => occ.url),
    ).toEqual([signedUrl]);
  });

  test("decodes XML ampersand entities in RSS enclosures, Atom enclosures, MRSS media, and entry links without sending literal &amp;", () => {
    const expectedUrl =
      "https://cdn.example/figure(2026).png?signature=exact-request-target&expires=2000000000";
    const xmlEncodedUrl = expectedUrl.replaceAll("&", "&amp;");
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">
        <channel>
          <title>Signed Query RSS</title>
          <link>https://example.com</link>
          <item>
            <guid>urn:rss:signed-query:1</guid>
            <title>RSS Enclosure Query</title>
            <link>https://example.com/post?a=1&amp;b=2</link>
            <enclosure url="${xmlEncodedUrl}" type="image/png" />
            <description>Short summary.</description>
          </item>
          <item>
            <guid>urn:rss:signed-query:2</guid>
            <title>MRSS Query</title>
            <media:content url="${xmlEncodedUrl}" medium="image" />
            <description>Short summary.</description>
          </item>
        </channel>
      </rss>`;
    const parsedRss = parseFeedDocument(rss, "https://example.com/rss.xml");
    expect(parsedRss.entries[0]?.url).toBe("https://example.com/post?a=1&b=2");
    expect(
      scanCommonMarkImageOccurrences(
        parsedRss.entries[0]?.markdownBody ?? "",
      ).map((occ) => occ.url),
    ).toEqual([expectedUrl]);
    expect(
      scanCommonMarkImageOccurrences(
        parsedRss.entries[1]?.markdownBody ?? "",
      ).map((occ) => occ.url),
    ).toEqual([expectedUrl]);

    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Signed Query Atom</title>
        <entry>
          <id>urn:atom:signed-query:1</id>
          <title>Atom Enclosure Query</title>
          <link rel="enclosure" type="image/png" href="${xmlEncodedUrl}" />
          <summary>Short summary.</summary>
        </entry>
      </feed>`;
    const parsedAtom = parseFeedDocument(atom, "https://example.com/atom.xml");
    expect(
      scanCommonMarkImageOccurrences(
        parsedAtom.entries[0]?.markdownBody ?? "",
      ).map((occ) => occ.url),
    ).toEqual([expectedUrl]);
  });

  test("extracts and deduplicates CommonMark reference-style images in RSS entries", () => {
    const signedUrl =
      "https://cdn.example/figure(2026).png?signature=exact-request-target";
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">
        <channel>
          <title>Ref Image RSS</title>
          <link>https://example.com</link>
          <item>
            <guid>urn:rss:ref-img:1</guid>
            <title>Reference Image Entry</title>
            <media:thumbnail url="${signedUrl}" />
            <description><![CDATA[🐝 Intro

![Figure][fig]

[fig]: <${signedUrl}>

After.]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(rss, "https://example.com/rss.xml");
    const body = parsed.entries[0]?.markdownBody ?? "";
    expect(body).not.toContain("![](");
    expect(scanCommonMarkImageOccurrences(body).map((occ) => occ.url)).toEqual([
      signedUrl,
    ]);
  });

  test("ignores HTML tags inside Markdown HTML comments so articles are not flattened", () => {
    const markdownWithComment = [
      "<!-- <div>example</div> -->",
      "",
      "Heading",
      "=======",
      "",
      "Paragraph one.",
      "",
      "Paragraph two.",
      "",
      "- Item one.",
      "- Item two.",
    ].join("\n");
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Comment Markdown RSS</title>
          <link>https://example.com</link>
          <item>
            <guid>urn:rss:comment-md:1</guid>
            <title>Comment Markdown</title>
            <description><![CDATA[${markdownWithComment}]]></description>
          </item>
          <item>
            <guid>urn:rss:comment-html:2</guid>
            <title>Comment Before Real HTML</title>
            <description><![CDATA[<!-- banner --><div>Real HTML body</div>]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(rss, "https://example.com/rss.xml");
    expect(parsed.entries[0]?.markdownBody).toBe(markdownWithComment);
    expect(parsed.entries[1]?.markdownBody).toBe("Real HTML body");
  });

  test("preserves leading indented code blocks in RSS and Atom entries without promoting them to prose or HTML", () => {
    const leadingCode = [
      "    ![Literal](https://cdn.example/leading-code.png)",
      "",
      "Reader text.",
    ].join("\n");
    const leadingHtmlCode = [
      "    <div>Code sample</div>",
      "",
      "- Main text",
      "",
      "      <div>Literal example</div>",
    ].join("\n");
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Leading Code RSS</title>
          <link>https://example.com</link>
          <item>
            <guid>urn:rss:leading-code:1</guid>
            <title>Leading Image Code</title>
            <description><![CDATA[${leadingCode}]]></description>
          </item>
          <item>
            <guid>urn:rss:leading-html-code:2</guid>
            <title>Leading HTML Code</title>
            <description><![CDATA[${leadingHtmlCode}]]></description>
          </item>
        </channel>
      </rss>`;
    const parsedRss = parseFeedDocument(rss, "https://example.com/rss.xml");
    expect(parsedRss.entries[0]?.markdownBody).toBe(leadingCode);
    expect(
      scanCommonMarkImageOccurrences(parsedRss.entries[0]?.markdownBody ?? ""),
    ).toEqual([]);
    expect(parsedRss.entries[1]?.markdownBody).toBe(leadingHtmlCode);

    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Leading Code Atom</title>
        <entry>
          <id>urn:atom:leading-code:1</id>
          <title>Atom Leading Code</title>
          <content type="text"><![CDATA[${leadingCode}]]></content>
        </entry>
      </feed>`;
    const parsedAtom = parseFeedDocument(atom, "https://example.com/atom.xml");
    expect(parsedAtom.entries[0]?.markdownBody).toBe(leadingCode);

    const bomAtom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>BOM Leading Code Atom</title>
        <entry>
          <id>urn:atom:bom-leading-code:1</id>
          <title>Atom BOM Leading Code</title>
          <content type="text"><![CDATA[\uFEFF${leadingCode}]]></content>
        </entry>
      </feed>`;
    const parsedBomAtom = parseFeedDocument(
      bomAtom,
      "https://example.com/atom.xml",
    );
    expect(parsedBomAtom.entries[0]?.markdownBody).toBe(leadingCode);
    expect(
      scanCommonMarkImageOccurrences(
        parsedBomAtom.entries[0]?.markdownBody ?? "",
      ),
    ).toEqual([]);
  });

  test("preserves Markdown headings, lists, paragraph breaks, and indented code blocks when inline HTML appears in prose", () => {
    const markdownWithInlineEm = [
      "Heading",
      "=======",
      "",
      "- Main text with <em>emphasis</em>",
      "",
      '      <iframe src="https://example.test/sample">Literal tutorial example</iframe>',
      "",
      "- More narrative.",
    ].join("\n");
    const twoParagraphsWithInlineEm = [
      "First paragraph with <em>emphasis</em>.",
      "",
      "Second paragraph.",
    ].join("\n");
    const singleParagraphInlineHtml =
      'Check out <a href="https://example.com/post">this post</a>';

    expect(looksLikeHtmlFragment(markdownWithInlineEm)).toBe(false);
    expect(looksLikeHtmlFragment(twoParagraphsWithInlineEm)).toBe(false);
    expect(looksLikeHtmlFragment(singleParagraphInlineHtml)).toBe(true);
    expect(
      looksLikeHtmlFragment(
        "<div>\n    <p>First</p>\n\n    <p>Second</p>\n</div>",
      ),
    ).toBe(true);

    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Inline HTML Markdown RSS</title>
          <link>https://example.com</link>
          <item>
            <guid>urn:rss:inline-html-md:1</guid>
            <title>Inline EM Markdown</title>
            <description><![CDATA[${markdownWithInlineEm}]]></description>
          </item>
          <item>
            <guid>urn:rss:inline-html-md:2</guid>
            <title>Two Paragraphs Inline EM</title>
            <description><![CDATA[${twoParagraphsWithInlineEm}]]></description>
          </item>
          <item>
            <guid>urn:rss:inline-html-md:3</guid>
            <title>Single Inline HTML Link</title>
            <description><![CDATA[${singleParagraphInlineHtml}]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(rss, "https://example.com/rss.xml");
    expect(parsed.entries[0]?.markdownBody).toBe(markdownWithInlineEm);
    expect(parsed.entries[1]?.markdownBody).toBe(twoParagraphsWithInlineEm);
    expect(parsed.entries[2]?.markdownBody).toBe(
      "Check out [this post](https://example.com/post)",
    );
  });

  test("preserves valid inline syntax when normalizing reference image destinations containing spaces and angle brackets", () => {
    const markdown = [
      "Intro",
      "",
      "![Figure][fig]",
      "",
      "![Signed][signed]",
      "",
      "[fig]: <https://cdn.example/figure one.png>",
      "[signed]: <https://cdn.example/figure (2026) one.png?signature=exact&expires=2000>",
    ].join("\n");
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Spaced Ref RSS</title>
          <link>https://example.com</link>
          <item>
            <guid>urn:rss:spaced-ref:1</guid>
            <title>Spaced Ref</title>
            <description><![CDATA[${markdown}]]></description>
            <enclosure url="https://cdn.example/figure%20one.png" type="image/png" length="123" />
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(rss, "https://example.com/rss.xml");
    const body = parsed.entries[0]?.markdownBody ?? "";
    expect(body).not.toContain("![](https://cdn.example/figure%20one.png)");

    const normalized = normalizeCommonMarkReferenceImages(body, () => true);
    expect(
      scanCommonMarkImageOccurrences(normalized).map((occ) => occ.url),
    ).toEqual([
      "https://cdn.example/figure%20one.png",
      "https://cdn.example/figure%20(2026)%20one.png?signature=exact&expires=2000",
    ]);
  });

  test("preserves multi-blank-line spacing inside unrelated fenced and indented code blocks when pruning reference image definitions", () => {
    const fencedBlock = "```txt\nline 1\n\n\nline 2\n```";
    const indentedBlock = "    code 1\n\n\n    code 2";
    const markdown = [
      fencedBlock,
      "",
      indentedBlock,
      "",
      "![Figure][fig]",
      "",
      "[fig]: https://cdn.example/figure.png",
      "",
      "After.",
    ].join("\n");

    const normalized = normalizeCommonMarkReferenceImages(markdown, () => true);
    expect(normalized).toContain(fencedBlock);
    expect(normalized).toContain(indentedBlock);
    expect(normalized).toContain(
      "![Figure](https://cdn.example/figure.png)\n\nAfter.",
    );
    expect(normalized).not.toContain("[fig]:");
  });

  test("preserves indented shell code alongside inline HTML img while still converting HTML containers with blank lines before hash headings", () => {
    const markdownWithCodeAndImg = [
      "Before <em>text</em>.",
      "",
      '    echo "hello"',
      "",
      'After <img src="https://cdn.example/feed.png" alt="Chart">',
    ].join("\n");
    const pureHtmlWithBlankLines = [
      "<div>",
      "",
      "#1 Product Launch",
      "",
      "<p>Intro</p>",
      "",
      "<figure>",
      "",
      '<img src="https://cdn.example/hero.png" alt="Chart">',
      "</figure>",
      "</div>",
    ].join("\n");
    const htmlWithBlankLineAndMarkdownHeading = [
      "<div>",
      "",
      "#1 Product Launch",
      "",
      "<p>Intro</p>",
      "",
      "<figure>",
      "",
      "# Overview",
      "",
      '<img src="https://cdn.example/hero.png" alt="Chart">',
      "</figure>",
      "</div>",
    ].join("\n");
    const standaloneImg = '<img src="https://cdn.example/solo.png" alt="Solo">';

    expect(looksLikeHtmlFragment(markdownWithCodeAndImg)).toBe(false);
    expect(looksLikeHtmlFragment(pureHtmlWithBlankLines)).toBe(true);
    expect(looksLikeHtmlFragment(htmlWithBlankLineAndMarkdownHeading)).toBe(
      false,
    );
    expect(looksLikeHtmlFragment(standaloneImg)).toBe(true);

    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Container vs Code RSS</title>
          <link>https://example.com</link>
          <item>
            <guid>urn:rss:md-code-img:1</guid>
            <title>Markdown Code And Inline Img</title>
            <description><![CDATA[${markdownWithCodeAndImg}]]></description>
          </item>
          <item>
            <guid>urn:rss:html-figure-hash:2</guid>
            <title>HTML Figure With Blank Line</title>
            <description><![CDATA[${htmlWithBlankLineAndMarkdownHeading}]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(rss, "https://example.com/rss.xml");
    expect(parsed.entries[0]?.markdownBody).toBe(
      [
        "Before <em>text</em>.",
        "",
        '    echo "hello"',
        "",
        "After ![Chart](https://cdn.example/feed.png)",
      ].join("\n"),
    );
    expect(parsed.entries[1]?.markdownBody).toContain("# Overview");
    expect(parsed.entries[1]?.markdownBody).toContain(
      "![Chart](https://cdn.example/hero.png)",
    );
  });

  test("normalizes backslash and C0 control character entities identically to CommonMark URI encoding", () => {
    const markdown = [
      "![Backslash][bs]",
      "",
      "![Control][ctrl]",
      "",
      "![Tab][tab]",
      "",
      "[bs]: http://fixture.almetia.test/assets/chart&#92;(1).png?sig=x+y&expires=20",
      "[ctrl]: http://fixture.almetia.test/assets/control.png?sig=x&#1;y(1)&expires=20",
      "[tab]: http://fixture.almetia.test/assets/chart.png?sig=abc&#9;(1)&expires=20",
    ].join("\n");

    const normalized = normalizeCommonMarkReferenceImages(markdown, () => true);
    const urls = scanCommonMarkImageOccurrences(normalized).map(
      (occ) => occ.url,
    );
    expect(urls).toEqual([
      "http://fixture.almetia.test/assets/chart%5C(1).png?sig=x+y&expires=20",
      "http://fixture.almetia.test/assets/control.png?sig=x%EF%BF%BDy(1)&expires=20",
      "http://fixture.almetia.test/assets/chart.png?sig=abc%09(1)&expires=20",
    ]);
    expect(urls.map((u) => new URL(u).pathname + new URL(u).search)).toEqual([
      "/assets/chart%5C(1).png?sig=x+y&expires=20",
      "/assets/control.png?sig=x%EF%BF%BDy(1)&expires=20",
      "/assets/chart.png?sig=abc%09(1)&expires=20",
    ]);
  });

  test("escapes unescaped alt brackets outside code spans and nested parens in titles when normalizing reference images", () => {
    const markdown = [
      "Before 🧭.",
      "",
      "![Revenue [USD]][chart]",
      "",
      "![Revenue [USD] and `[EUR]`][titled]",
      "",
      "[chart]: http://fixture.almetia.test/assets/paren(1).png",
      '[titled]: http://fixture.almetia.test/assets/paren(2).png "Notes ((USD))"',
      "",
      "After.",
    ].join("\n");

    const normalized = normalizeCommonMarkReferenceImages(markdown, () => true);
    expect(normalized).toContain(
      "![Revenue \\[USD\\]](http://fixture.almetia.test/assets/paren\\(1\\).png)",
    );
    expect(normalized).toContain(
      '![Revenue \\[USD\\] and `[EUR]`](http://fixture.almetia.test/assets/paren\\(2\\).png "Notes ((USD\\)\\)")',
    );
  });

  test("does not count HTML tags inside quoted attributes or raw script blocks toward open HTML container depth", () => {
    const markdownWithQuotedAttrDiv = [
      '<div data-example="<div>">Old layout</div>',
      "",
      "# Heading",
      "",
      "```txt",
      "fenced line",
      "```",
    ].join("\n");
    const htmlWithQuotedClosingDiv = [
      '<div data-example="</div>">',
      "",
      "First paragraph.",
      "",
      "Second paragraph.",
      "",
      '<img src="https://cdn.example/hero.png" alt="Hero">',
      "</div>",
    ].join("\n");
    const markdownWithScriptDiv = [
      '<script>const example = "<div>";</script>',
      "",
      "# Heading",
      "",
      "```txt",
      "code",
      "```",
    ].join("\n");

    expect(looksLikeHtmlFragment(markdownWithQuotedAttrDiv)).toBe(false);
    expect(looksLikeHtmlFragment(htmlWithQuotedClosingDiv)).toBe(true);
    expect(looksLikeHtmlFragment(markdownWithScriptDiv)).toBe(false);

    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Quoted Attr RSS</title>
          <link>https://example.com</link>
          <item>
            <guid>urn:rss:quoted-attr:1</guid>
            <title>Quoted Div Attr</title>
            <description><![CDATA[${markdownWithQuotedAttrDiv}]]></description>
          </item>
          <item>
            <guid>urn:rss:quoted-close-attr:2</guid>
            <title>Quoted Closing Div Attr</title>
            <description><![CDATA[${htmlWithQuotedClosingDiv}]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(rss, "https://example.com/rss.xml");
    expect(parsed.entries[0]?.markdownBody).toBe(markdownWithQuotedAttrDiv);
    expect(parsed.entries[1]?.markdownBody).toContain(
      "![Hero](https://cdn.example/hero.png)",
    );
  });

  test("normalizes fresh inline images containing parentheses, spaces, alt brackets, and title parens idempotently", () => {
    const markdown = [
      "![Revenue](http://fixture.almetia.test/assets/paren(1).png)",
      "",
      '![Revenue [USD]](http://fixture.almetia.test/assets/paren(2).png "Notes (USD)")',
      "",
      "![Angle](<http://fixture.almetia.test/assets/figure (2026) one.png?sig=exact>)",
    ].join("\n");

    const normalized = normalizeCommonMarkReferenceImages(markdown, () => true);
    expect(normalized).toBe(
      [
        "![Revenue](http://fixture.almetia.test/assets/paren\\(1\\).png)",
        "",
        '![Revenue \\[USD\\]](http://fixture.almetia.test/assets/paren\\(2\\).png "Notes (USD\\)")',
        "",
        "![Angle](http://fixture.almetia.test/assets/figure%20\\(2026\\)%20one.png?sig=exact)",
      ].join("\n"),
    );
    expect(normalizeCommonMarkReferenceImages(normalized, () => true)).toBe(
      normalized,
    );
  });

  test("preserves exact CommonMark alt text when image alt contains reference or inline links", () => {
    const markdown = [
      "![Revenue [USD][units]][chart]",
      "",
      "![Revenue [USD] and [EUR][eur] and [GBP](https://example.com/gbp)][mixed]",
      "",
      "![Revenue [see `[USD]`][units]](http://fixture.almetia.test/assets/paren(3).png)",
      "",
      "[units]: https://example.com/usd",
      "[eur]: https://example.com/eur",
      "[chart]: http://fixture.almetia.test/assets/paren(1).png",
      "[mixed]: http://fixture.almetia.test/assets/paren(2).png",
    ].join("\n");

    const normalized = normalizeCommonMarkReferenceImages(markdown, () => true);
    expect(micromark(normalized)).toBe(micromark(markdown));
    expect(normalized).toContain(
      "![Revenue USD](http://fixture.almetia.test/assets/paren\\(1\\).png)",
    );
    expect(normalized).toContain(
      "![Revenue \\[USD\\] and EUR and GBP](http://fixture.almetia.test/assets/paren\\(2\\).png)",
    );
    expect(normalized).toContain(
      "![Revenue see \\[USD\\]](http://fixture.almetia.test/assets/paren\\(3\\).png)",
    );
  });

  test("tracks multiline raw-text HTML tags like title across blank-line tokens so inner div does not flatten later Markdown", () => {
    const markdownWithMultilineTitle = [
      "<title>",
      "",
      "<div>",
      "</title>",
      "",
      "# Heading",
      "",
      "```txt",
      "fenced line",
      "```",
    ].join("\n");
    const markdownWithSplitTitleClose = [
      "<title>",
      "",
      "<div>",
      "",
      "</title>",
      "",
      "# Heading",
    ].join("\n");

    expect(looksLikeHtmlFragment(markdownWithMultilineTitle)).toBe(false);
    expect(looksLikeHtmlFragment(markdownWithSplitTitleClose)).toBe(false);

    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Multiline Title RSS</title>
          <link>https://example.com</link>
          <item>
            <guid>urn:rss:multiline-title:1</guid>
            <title>Multiline Title</title>
            <description><![CDATA[${markdownWithMultilineTitle}]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(rss, "https://example.com/rss.xml");
    expect(parsed.entries[0]?.markdownBody).toBe(markdownWithMultilineTitle);
  });

  test("preserves exact CommonMark alt text for formatted links and deeply nested images in a single idempotent pass", () => {
    const url = "http://fixture.almetia.test/assets/paren(1).png";
    const formattedLinkInAlt = `![x[_USD_](https://example.org)y](${url})`;
    const outerEmWrappingLink = `![a_[USD](https://example.org)_b](${url})`;
    const deepNestedImages = `![Outer ![Inner ![Middle ![Deep](${url})](${url}?m)](${url}?i)](${url}?o)`;

    for (const sample of [
      formattedLinkInAlt,
      outerEmWrappingLink,
      deepNestedImages,
    ]) {
      const normalized = normalizeCommonMarkReferenceImages(sample, () => true);
      expect(micromark(normalized)).toBe(micromark(sample));
      expect(normalizeCommonMarkReferenceImages(normalized, () => true)).toBe(
        normalized,
      );
    }

    expect(
      normalizeCommonMarkReferenceImages(formattedLinkInAlt, () => true),
    ).toBe("![xUSDy](http://fixture.almetia.test/assets/paren\\(1\\).png)");
    expect(
      normalizeCommonMarkReferenceImages(deepNestedImages, () => true),
    ).toBe(
      "![Outer Inner Middle Deep](http://fixture.almetia.test/assets/paren\\(1\\).png?o)",
    );
  });

  test("preserves valid images when flattening alt text containing trailing-space or backslash hard breaks", () => {
    const trailingHardBreak =
      "![A [B](https://example.com)  \nC](https://example.com/a.png)";
    const backslashHardBreak =
      "![A [B](https://example.com)\\\nC](https://example.com/a.png)";

    for (const sample of [trailingHardBreak, backslashHardBreak]) {
      const normalized = normalizeCommonMarkReferenceImages(sample, () => true);
      expect(normalized).toBe("![A B\nC](https://example.com/a.png)");
      expect(micromark(normalized)).toBe(micromark(sample));
      expect(
        scanCommonMarkImageOccurrences(normalized).map((occ) => occ.url),
      ).toEqual(["https://example.com/a.png"]);
      expect(normalizeCommonMarkReferenceImages(normalized, () => true)).toBe(
        normalized,
      );
    }
  });

  test("keeps flattened alt text literal across line-start block markers, email autolinks, and character references", () => {
    const hashLine =
      "![A [B](https://example.com)\n\\# C](https://example.com/a.png)";
    const quoteAndListLines =
      "![A [B](https://example.com)\n\\> Q\n\\- item\n\\+ plus\n1\\. ord\n2\\) paren](https://example.com/a.png)";
    const setextLine =
      "![A [B](https://example.com)\n\\===\nC](https://example.com/a.png)";
    const autolinkAndEntity =
      "![A [B](https://example.com) &lt;42@example.com&gt; &amp;copy;](https://example.com/a.png)";

    for (const sample of [
      hashLine,
      quoteAndListLines,
      setextLine,
      autolinkAndEntity,
    ]) {
      const normalized = normalizeCommonMarkReferenceImages(sample, () => true);
      expect(micromark(normalized)).toBe(micromark(sample));
      expect(
        scanCommonMarkImageOccurrences(normalized).map((occ) => occ.url),
      ).toEqual(["https://example.com/a.png"]);
      expect(normalizeCommonMarkReferenceImages(normalized, () => true)).toBe(
        normalized,
      );
    }

    expect(
      normalizeCommonMarkReferenceImages(autolinkAndEntity, () => true),
    ).toBe("![A B <42@example.com\\> `&`copy;](https://example.com/a.png)");
  });

  test("classifies HTML with multiline quoted attributes and multiline comments as HTML without leaking attribute text as Markdown", () => {
    const htmlWithMultilineAttr = [
      '<div title="one',
      "",
      "# Attribute text",
      "",
      'two">Visible <img src="https://example.com/a.png"></div>',
    ].join("\n");
    const htmlWithMultilineComment = [
      "<!-- one",
      "",
      "# Comment heading",
      "",
      "two -->",
      '<p>Visible <img src="https://example.com/b.png"></p>',
    ].join("\n");
    const markdownWithCodeAttr = [
      'Use `<div title="one` to test.',
      "",
      "# Real Heading",
      "",
      'Closing `two"></div>` inline.',
    ].join("\n");

    expect(looksLikeHtmlFragment(htmlWithMultilineAttr)).toBe(true);
    expect(looksLikeHtmlFragment(htmlWithMultilineComment)).toBe(true);
    expect(looksLikeHtmlFragment(markdownWithCodeAttr)).toBe(false);

    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Multiline Attr RSS</title>
          <link>https://example.com</link>
          <item>
            <guid>urn:rss:multiline-attr:1</guid>
            <title>Multiline Attr</title>
            <description><![CDATA[${htmlWithMultilineAttr}]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(rss, "https://example.com/rss.xml");
    const body = parsed.entries[0]?.markdownBody ?? "";
    expect(body).not.toContain("Attribute text");
    expect(scanCommonMarkImageOccurrences(body).map((occ) => occ.url)).toEqual([
      "https://example.com/a.png",
    ]);
  });

  test("closes raw-text HTML tags inside code-like text and ignores unclosed raw-text tags in Markdown prose", () => {
    const markdownWithCodeWrappedTitleClose = [
      "<title>",
      "",
      "`</title>`",
      "",
      "# Heading",
      "",
      "![Caption](https://example.com/a.png)",
    ].join("\n");
    const markdownWithUnclosedTitleInProse = [
      "The <title> element sets the document title.",
      "",
      "# Heading",
      "",
      "![Caption](https://example.com/b.png)",
    ].join("\n");
    const markdownWithBacktickTitle = [
      "Use `<title>` in HTML head.",
      "",
      "# Heading",
    ].join("\n");

    expect(looksLikeHtmlFragment(markdownWithCodeWrappedTitleClose)).toBe(
      false,
    );
    expect(looksLikeHtmlFragment(markdownWithUnclosedTitleInProse)).toBe(false);
    expect(looksLikeHtmlFragment(markdownWithBacktickTitle)).toBe(false);

    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Raw Text Close RSS</title>
          <link>https://example.com</link>
          <item>
            <guid>urn:rss:raw-text-close:1</guid>
            <title>Raw Text Close</title>
            <description><![CDATA[${markdownWithCodeWrappedTitleClose}]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(rss, "https://example.com/rss.xml");
    expect(parsed.entries[0]?.markdownBody).toBe(
      markdownWithCodeWrappedTitleClose,
    );
  });

  test("preserves blockquote continuation markers on multiline flattened and reference image captions", () => {
    const quotedInnerLink =
      "> ![A [B](https://example.com)\n> C](https://example.com/a.png)";
    const nestedQuotedInnerLink =
      "> > ![A [B](https://example.com)\n> > \\# C](https://example.com/a.png)";
    const quotedRefLazy = [
      "> ![A",
      "B][pic]",
      "",
      "[pic]: https://example.com/b.png",
    ].join("\n");

    const normalizedSingle = normalizeCommonMarkReferenceImages(
      quotedInnerLink,
      () => true,
    );
    expect(normalizedSingle).toBe("> ![A B\n> C](https://example.com/a.png)");
    expect(micromark(normalizedSingle)).toBe(micromark(quotedInnerLink));
    expect(
      normalizeCommonMarkReferenceImages(normalizedSingle, () => true),
    ).toBe(normalizedSingle);

    const normalizedNested = normalizeCommonMarkReferenceImages(
      nestedQuotedInnerLink,
      () => true,
    );
    expect(normalizedNested).toBe(
      ">> ![A B\n>> \\# C](https://example.com/a.png)",
    );
    expect(micromark(normalizedNested)).toBe(micromark(nestedQuotedInnerLink));

    const normalizedLazy = normalizeCommonMarkReferenceImages(
      quotedRefLazy,
      () => true,
    );
    expect(normalizedLazy).toBe("> ![A\n> B](https://example.com/b.png)");
  });

  test("does not let raw-text closing tags inside Markdown code spans or fences erase intervening headings", () => {
    for (const tag of ["title", "script", "style", "textarea"]) {
      const markdownWithInlineClose = [
        `About <${tag}> tags.`,
        "",
        "# Keep me",
        "",
        `Close with \`</${tag}>\`.`,
      ].join("\n");
      const markdownWithFencedClose = [
        `About <${tag}> tags.`,
        "",
        "# Keep me",
        "",
        "```html",
        `</${tag}>`,
        "```",
      ].join("\n");
      expect(looksLikeHtmlFragment(markdownWithInlineClose)).toBe(false);
      expect(looksLikeHtmlFragment(markdownWithFencedClose)).toBe(false);
    }

    const rssBody = [
      "About <title> tags.",
      "",
      "# Keep me",
      "",
      "Close with `</title>`.",
    ].join("\n");
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Inline Code Close Tag RSS</title>
          <link>https://example.com</link>
          <item>
            <guid>urn:rss:inline-close-tag:1</guid>
            <title>Inline Close Tag</title>
            <description><![CDATA[${rssBody}]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(rss, "https://example.com/rss.xml");
    expect(parsed.entries[0]?.markdownBody).toBe(rssBody);
  });

  test("converts raw HTML img elements inside mixed Markdown RSS content:encoded and Atom untyped content into Markdown images", () => {
    const mixedBody =
      '# Heading\n\n<img src="https://example.com/a.png" alt="Figure">\n\nKeep `<img src="https://example.com/code.png">` in code.';
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
        <channel>
          <title>Mixed Markdown RSS</title>
          <item>
            <guid>urn:rss:mixed-md-img:1</guid>
            <title>Mixed Markdown Image</title>
            <content:encoded><![CDATA[${mixedBody}]]></content:encoded>
          </item>
        </channel>
      </rss>`;
    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Mixed Markdown Atom</title>
        <entry>
          <id>urn:atom:mixed-md-img:1</id>
          <title>Mixed Markdown Atom Entry</title>
          <content><![CDATA[${mixedBody}]]></content>
        </entry>
      </feed>`;

    const parsedRss = parseFeedDocument(rss, "https://example.com/rss.xml");
    const parsedAtom = parseFeedDocument(atom, "https://example.com/atom.xml");
    for (const parsed of [parsedRss, parsedAtom]) {
      const body = parsed.entries[0]?.markdownBody ?? "";
      expect(body).toContain("# Heading");
      expect(body).toContain("![Figure](https://example.com/a.png)");
      expect(body).toContain('`<img src="https://example.com/code.png">`');
      expect(
        scanCommonMarkImageOccurrences(body).map((occ) => occ.url),
      ).toEqual(["https://example.com/a.png"]);
    }
  });

  test("does not let an unclosed fence-like line inside a valid HTML title skip the closing title tag", () => {
    const htmlWithTildeLineInTitle = [
      "<title>Title",
      "",
      "~~~",
      "",
      "</title>",
      "",
      '<p>Visible</p><img src="feed.png" alt="Figure">',
    ].join("\n");

    expect(looksLikeHtmlFragment(htmlWithTildeLineInTitle)).toBe(true);
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Tilde Title RSS</title>
          <item>
            <guid>urn:rss:tilde-title:1</guid>
            <title>Tilde Title</title>
            <description><![CDATA[${htmlWithTildeLineInTitle}]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(
      rss,
      "http://fixture.almetia.test/assets/r23.rss.xml",
    );
    const body = parsed.entries[0]?.markdownBody ?? "";
    expect(body).toContain("Visible");
    expect(body).toContain(
      "![Figure](http://fixture.almetia.test/assets/feed.png)",
    );
  });

  test("converts multiline HTML img tags inside Markdown blockquotes without leaving trailing tag characters", () => {
    const quotedMultilineImg = [
      "# Heading",
      "",
      "> <img",
      '> src="feed.png" alt="A">',
    ].join("\n");
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Quoted Multiline Img RSS</title>
          <item>
            <guid>urn:rss:quoted-multiline-img:1</guid>
            <title>Quoted Multiline Img</title>
            <description><![CDATA[${quotedMultilineImg}]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(
      rss,
      "http://fixture.almetia.test/assets/r23.rss.xml",
    );
    expect(parsed.entries[0]?.markdownBody).toBe(
      "# Heading\n\n> ![A](http://fixture.almetia.test/assets/feed.png)",
    );
  });

  test("unwraps only matched HTML figure spans while preserving trailing blockquote lines and fenced code blocks", () => {
    const quotedFigure = [
      "# Heading",
      "",
      '> <figure><img src="feed.png" alt="Figure"></figure>',
      "> Still quoted.",
    ].join("\n");
    const figureBeforeFence = [
      "# Heading",
      "",
      '<figure><img src="feed.png"></figure>',
      "~~~html",
      '<img src="substack.png">',
      "~~~",
      "",
      "Visible paragraph",
      "",
      "## Visible heading",
    ].join("\n");
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Figure Scope RSS</title>
          <item>
            <guid>urn:rss:figure-quoted:1</guid>
            <title>Quoted Figure</title>
            <description><![CDATA[${quotedFigure}]]></description>
          </item>
          <item>
            <guid>urn:rss:figure-fence:2</guid>
            <title>Figure Before Fence</title>
            <description><![CDATA[${figureBeforeFence}]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(
      rss,
      "http://fixture.almetia.test/assets/r23.rss.xml",
    );
    const bodyQuoted = parsed.entries[0]?.markdownBody ?? "";
    expect(bodyQuoted).toBe(
      [
        "# Heading",
        "",
        "> ![Figure](http://fixture.almetia.test/assets/feed.png)",
        "> Still quoted.",
      ].join("\n"),
    );

    const bodyFence = parsed.entries[1]?.markdownBody ?? "";
    expect(bodyFence).toBe(
      [
        "# Heading",
        "",
        "![](http://fixture.almetia.test/assets/feed.png)",
        "~~~html",
        '<img src="substack.png">',
        "~~~",
        "",
        "Visible paragraph",
        "",
        "## Visible heading",
      ].join("\n"),
    );
    expect(
      scanCommonMarkImageOccurrences(bodyFence).map((occ) => occ.url),
    ).toEqual(["http://fixture.almetia.test/assets/feed.png"]);
  });

  test("converts inline HTML picture spans together with raster source candidates", () => {
    const body = [
      "# Heading",
      "",
      'See <picture><source srcset="feed.png 2x"><img src="vector.svg" alt="Figure"></picture>.',
    ].join("\n");
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Inline Picture RSS</title>
          <item>
            <guid>urn:rss:inline-picture:1</guid>
            <title>Inline Picture</title>
            <description><![CDATA[${body}]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(
      rss,
      "http://fixture.almetia.test/assets/r23.rss.xml",
    );
    expect(parsed.entries[0]?.markdownBody).toBe(
      "# Heading\n\nSee ![Figure](http://fixture.almetia.test/assets/feed.png).",
    );
  });

  test("converts multiline HTML img and figure tags inside list-item blockquotes", () => {
    const listQuotedImg = [
      "# Heading",
      "",
      "- > <img",
      '  > src="feed.png" alt="A">',
    ].join("\n");
    const orderedQuotedImg = [
      "# Heading",
      "",
      "10. > <img",
      '    > src="feed.png" alt="B">',
    ].join("\n");
    const listQuotedFigure = [
      "# Heading",
      "",
      "- > <figure>",
      '  >   <img src="feed.png" alt="C">',
      "  > </figure>",
      "  > Still quoted.",
    ].join("\n");
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>List Blockquote HTML RSS</title>
          <item>
            <guid>urn:rss:list-bq-img:1</guid>
            <title>Unordered List Blockquote Img</title>
            <description><![CDATA[${listQuotedImg}]]></description>
          </item>
          <item>
            <guid>urn:rss:list-bq-img:2</guid>
            <title>Ordered List Blockquote Img</title>
            <description><![CDATA[${orderedQuotedImg}]]></description>
          </item>
          <item>
            <guid>urn:rss:list-bq-img:3</guid>
            <title>List Blockquote Figure</title>
            <description><![CDATA[${listQuotedFigure}]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(
      rss,
      "http://fixture.almetia.test/assets/r24.rss.xml",
    );
    expect(parsed.entries[0]?.markdownBody).toBe(
      "# Heading\n\n- > ![A](http://fixture.almetia.test/assets/feed.png)",
    );
    expect(parsed.entries[1]?.markdownBody).toBe(
      "# Heading\n\n10. > ![B](http://fixture.almetia.test/assets/feed.png)",
    );
    expect(parsed.entries[2]?.markdownBody).toBe(
      "# Heading\n\n- > ![C](http://fixture.almetia.test/assets/feed.png)\n  > Still quoted.",
    );
  });

  test("preserves raster picture sources even when a blank line appears inside picture", () => {
    const bodyWithBlankLine = [
      "# Heading",
      "",
      "Before <picture>",
      "",
      '<source srcset="feed.png" type="image/png">',
      '<img src="vector.svg" alt="A">',
      "</picture> afterwards.",
    ].join("\n");
    const bodyWithIndentedSource = [
      "# Heading",
      "",
      "Before <picture>",
      "",
      '    <source srcset="feed.png" type="image/png">',
      '    <img src="vector.svg" alt="B">',
      "</picture> afterwards.",
    ].join("\n");
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Blank-Line Picture RSS</title>
          <item>
            <guid>urn:rss:picture-blank:1</guid>
            <title>Picture With Blank Line</title>
            <description><![CDATA[${bodyWithBlankLine}]]></description>
          </item>
          <item>
            <guid>urn:rss:picture-blank:2</guid>
            <title>Picture With Indented Source After Blank Line</title>
            <description><![CDATA[${bodyWithIndentedSource}]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(
      rss,
      "http://fixture.almetia.test/assets/r24.rss.xml",
    );
    expect(parsed.entries[0]?.markdownBody).toBe(
      "# Heading\n\nBefore ![A](http://fixture.almetia.test/assets/feed.png) afterwards.",
    );
    expect(parsed.entries[1]?.markdownBody).toBe(
      "# Heading\n\nBefore ![B](http://fixture.almetia.test/assets/feed.png) afterwards.",
    );
  });

  test("classifies a leading HTML figure followed by a fenced code block as mixed Markdown instead of folding the fence", () => {
    const leadingFigureBeforeFence = [
      '<figure><img src="feed.png" alt="Hero"></figure>',
      "~~~html",
      '<img src="vector.svg">',
      "~~~",
      "",
      "Visible paragraph",
    ].join("\n");
    expect(looksLikeHtmlFragment(leadingFigureBeforeFence)).toBe(false);

    const pureHtmlPreFence = [
      "<p>Code sample:</p>",
      "<pre><code>",
      "~~~html",
      '<img src="feed.png" alt="InsidePre">',
      "~~~",
      "</code></pre>",
    ].join("\n");
    expect(looksLikeHtmlFragment(pureHtmlPreFence)).toBe(true);

    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Leading Figure Fence RSS</title>
          <item>
            <guid>urn:rss:leading-figure-fence:1</guid>
            <title>Leading Figure Before Fence</title>
            <description><![CDATA[${leadingFigureBeforeFence}]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(
      rss,
      "http://fixture.almetia.test/assets/r24.rss.xml",
    );
    expect(parsed.entries[0]?.markdownBody).toBe(
      [
        "![Hero](http://fixture.almetia.test/assets/feed.png)",
        "~~~html",
        '<img src="vector.svg">',
        "~~~",
        "",
        "Visible paragraph",
      ].join("\n"),
    );
  });

  test("converts following HTML paragraph and img after a multiline title containing a tilde line in mixed Markdown", () => {
    const body = [
      "# Heading",
      "",
      "<title>Title",
      "",
      "~~~",
      "",
      "</title>",
      "",
      '<p>Visible</p><img src="feed.png" alt="A">',
    ].join("\n");
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Mixed Title Tilde RSS</title>
          <item>
            <guid>urn:rss:mixed-title-tilde:1</guid>
            <title>Mixed Title Tilde</title>
            <description><![CDATA[${body}]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(
      rss,
      "http://fixture.almetia.test/assets/r24.rss.xml",
    );
    const md = parsed.entries[0]?.markdownBody ?? "";
    expect(md).toContain(
      "Visible\n\n![A](http://fixture.almetia.test/assets/feed.png)",
    );
    expect(scanCommonMarkImageOccurrences(md).map((occ) => occ.url)).toEqual([
      "http://fixture.almetia.test/assets/feed.png",
    ]);
  });

  test("ignores raw-text HTML tags inside list-item fenced code blocks so following images still convert", () => {
    const body = [
      "# Heading",
      "",
      "- ~~~html",
      "  <title>",
      "  ~~~",
      "",
      'See <img src="feed.png" alt="A">.',
      "",
      "Closing tag example: </title>.",
    ].join("\n");
    const orderedBody = [
      "# Heading",
      "",
      "10. ~~~html",
      "    <title>",
      "    ~~~",
      "",
      'See <img src="feed.png" alt="B">.',
      "",
      "Closing tag example: </title>.",
    ].join("\n");
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>List Fence Raw Text RSS</title>
          <item>
            <guid>urn:rss:list-fence-title:1</guid>
            <title>Unordered List Fence</title>
            <description><![CDATA[${body}]]></description>
          </item>
          <item>
            <guid>urn:rss:list-fence-title:2</guid>
            <title>Ordered List Fence</title>
            <description><![CDATA[${orderedBody}]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(
      rss,
      "http://fixture.almetia.test/assets/r25.rss.xml",
    );
    const md1 = parsed.entries[0]?.markdownBody ?? "";
    expect(md1).toContain("- ~~~html\n  <title>\n  ~~~");
    expect(md1).toContain(
      "See ![A](http://fixture.almetia.test/assets/feed.png).",
    );
    expect(scanCommonMarkImageOccurrences(md1).map((occ) => occ.url)).toEqual([
      "http://fixture.almetia.test/assets/feed.png",
    ]);

    const md2 = parsed.entries[1]?.markdownBody ?? "";
    expect(md2).toContain("10. ~~~html\n    <title>\n    ~~~");
    expect(md2).toContain(
      "See ![B](http://fixture.almetia.test/assets/feed.png).",
    );
  });

  test("does not pair a tilde line inside title with a real fenced code block later in the entry", () => {
    const withInfoFence = [
      "# Heading",
      "",
      "<title>Metadata",
      "",
      "~~~",
      "",
      "</title>",
      "",
      'See <img src="feed.png" alt="A">.',
      "",
      "~~~js",
      "const sample = 1;",
      "~~~",
    ].join("\n");
    const withPlainFence = withInfoFence.replace("~~~js", "~~~");
    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Later Fence Atom</title>
        <entry>
          <id>urn:atom:title-later-fence:1</id>
          <title>With Info Fence</title>
          <content><![CDATA[${withInfoFence}]]></content>
        </entry>
        <entry>
          <id>urn:atom:title-later-fence:2</id>
          <title>With Plain Fence</title>
          <content><![CDATA[${withPlainFence}]]></content>
        </entry>
      </feed>`;
    const parsed = parseFeedDocument(
      atom,
      "http://fixture.almetia.test/assets/r25.atom.xml",
    );
    for (const entry of parsed.entries) {
      expect(entry.markdownBody).toContain(
        "See ![A](http://fixture.almetia.test/assets/feed.png).",
      );
      expect(entry.markdownBody).toContain("const sample = 1;\n~~~");
      expect(
        scanCommonMarkImageOccurrences(entry.markdownBody).map(
          (occ) => occ.url,
        ),
      ).toEqual(["http://fixture.almetia.test/assets/feed.png"]);
    }
  });

  test("converts multiline HTML figures and imgs on 4-space ordered-list blockquote continuation lines", () => {
    const orderedFigureContinuation = [
      "# Heading",
      "",
      "10. > A quote.",
      "    > <figure>",
      "    > <img",
      '    > src="feed.png" alt="A">',
      "    > <figcaption>A caption.</figcaption>",
      "    > </figure>",
      "    > Still quoted.",
    ].join("\n");
    const orderedImgContinuation = [
      "# Heading",
      "",
      "10. > A quote.",
      "    > <img",
      '    > src="feed.png" alt="B">',
      "    > Still quoted.",
    ].join("\n");
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Ordered List Blockquote Continuation RSS</title>
          <item>
            <guid>urn:rss:ordered-bq-cont:1</guid>
            <title>Ordered Figure Continuation</title>
            <description><![CDATA[${orderedFigureContinuation}]]></description>
          </item>
          <item>
            <guid>urn:rss:ordered-bq-cont:2</guid>
            <title>Ordered Img Continuation</title>
            <description><![CDATA[${orderedImgContinuation}]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(
      rss,
      "http://fixture.almetia.test/assets/r25.rss.xml",
    );
    const figMd = parsed.entries[0]?.markdownBody ?? "";
    expect(figMd).toBe(
      [
        "# Heading",
        "",
        "10. > A quote.",
        "    > ![A](http://fixture.almetia.test/assets/feed.png)",
        "    > ",
        "    > A caption.",
        "    > Still quoted.",
      ].join("\n"),
    );
    expect(scanCommonMarkImageOccurrences(figMd).map((occ) => occ.url)).toEqual(
      ["http://fixture.almetia.test/assets/feed.png"],
    );

    const imgMd = parsed.entries[1]?.markdownBody ?? "";
    expect(imgMd).toBe(
      [
        "# Heading",
        "",
        "10. > A quote.",
        "    > ![B](http://fixture.almetia.test/assets/feed.png)",
        "    > Still quoted.",
      ].join("\n"),
    );
  });

  test("unwraps balanced HTML wrappers containing picture elements with internal blank lines", () => {
    const figurePictureBlank = [
      "# Heading",
      "",
      "<figure><picture>",
      "",
      '<img src="feed.png" alt="A">',
      "</picture></figure>",
    ].join("\n");
    const divPictureSourceBlank = [
      "# Heading",
      "",
      "<div>",
      "<picture>",
      '<source srcset="feed.png" type="image/png">',
      "",
      '<img src="vector.svg" alt="B">',
      "</picture>",
      "</div>",
    ].join("\n");
    const contiguousFigurePictureBlank = [
      "# Heading",
      "",
      "<p>Lead</p>",
      "<figure><picture>",
      "",
      '<img src="feed.png" alt="C">',
      "</picture></figure>",
    ].join("\n");
    const quotedFigurePictureBlank = [
      "# Heading",
      "",
      "> <figure><picture>",
      "> ",
      '> <img src="feed.png" alt="D">',
      "> </picture></figure>",
    ].join("\n");
    const unclosedPictureHeading = [
      "# Heading",
      "",
      "<figure><picture>",
      "",
      "# Keep Heading",
      "",
      '<img src="feed.png" alt="E">',
      "</figure>",
    ].join("\n");

    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Figure Picture Blank RSS</title>
          <item>
            <guid>urn:rss:fig-pic-blank:1</guid>
            <title>Figure Picture Blank</title>
            <description><![CDATA[${figurePictureBlank}]]></description>
          </item>
          <item>
            <guid>urn:rss:fig-pic-blank:2</guid>
            <title>Div Picture Source Blank</title>
            <description><![CDATA[${divPictureSourceBlank}]]></description>
          </item>
          <item>
            <guid>urn:rss:fig-pic-blank:3</guid>
            <title>Contiguous Figure Picture Blank</title>
            <description><![CDATA[${contiguousFigurePictureBlank}]]></description>
          </item>
          <item>
            <guid>urn:rss:fig-pic-blank:4</guid>
            <title>Quoted Figure Picture Blank</title>
            <description><![CDATA[${quotedFigurePictureBlank}]]></description>
          </item>
          <item>
            <guid>urn:rss:fig-pic-blank:5</guid>
            <title>Unclosed Picture Heading</title>
            <description><![CDATA[${unclosedPictureHeading}]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(
      rss,
      "http://fixture.almetia.test/assets/r26.rss.xml",
    );

    const md0 = parsed.entries[0]?.markdownBody ?? "";
    expect(md0).toBe(
      "# Heading\n\n![A](http://fixture.almetia.test/assets/feed.png)",
    );
    expect(scanCommonMarkImageOccurrences(md0).map((occ) => occ.url)).toEqual([
      "http://fixture.almetia.test/assets/feed.png",
    ]);

    const md1 = parsed.entries[1]?.markdownBody ?? "";
    expect(md1).toBe(
      "# Heading\n\n![B](http://fixture.almetia.test/assets/feed.png)",
    );
    expect(scanCommonMarkImageOccurrences(md1).map((occ) => occ.url)).toEqual([
      "http://fixture.almetia.test/assets/feed.png",
    ]);

    const md2 = parsed.entries[2]?.markdownBody ?? "";
    expect(md2).toBe(
      "# Heading\n\nLead\n\n![C](http://fixture.almetia.test/assets/feed.png)",
    );
    expect(scanCommonMarkImageOccurrences(md2).map((occ) => occ.url)).toEqual([
      "http://fixture.almetia.test/assets/feed.png",
    ]);

    const md3 = parsed.entries[3]?.markdownBody ?? "";
    expect(md3).toBe(
      "# Heading\n\n> ![D](http://fixture.almetia.test/assets/feed.png)",
    );
    expect(scanCommonMarkImageOccurrences(md3).map((occ) => occ.url)).toEqual([
      "http://fixture.almetia.test/assets/feed.png",
    ]);

    const md4 = parsed.entries[4]?.markdownBody ?? "";
    expect(md4).toContain("# Keep Heading");
    expect(scanCommonMarkImageOccurrences(md4).map((occ) => occ.url)).toEqual([
      "http://fixture.almetia.test/assets/feed.png",
    ]);
  });

  test("does not count literal tilde lines inside later balanced code fences when closing raw-text HTML", () => {
    const textareaThenFourTilde = [
      "# Heading",
      "",
      "<textarea>Metadata",
      "",
      "~~~",
      "",
      "</textarea>",
      "",
      'See <img src="feed.png" alt="A">.',
      "",
      "~~~~",
      "~~~",
      "~~~~",
    ].join("\n");
    const titleThenFourTilde = textareaThenFourTilde
      .replace("<textarea>", "<title>")
      .replace("</textarea>", "</title>")
      .replace('alt="A"', 'alt="B"');
    const titleThenBacktickTilde = [
      "# Heading",
      "",
      "<title>Metadata",
      "",
      "~~~",
      "",
      "</title>",
      "",
      'See <img src="feed.png" alt="C">.',
      "",
      "```",
      "~~~",
      "```",
    ].join("\n");
    const textareaBeforeUnclosedFence = [
      "# Heading",
      "",
      "<textarea>Metadata",
      "",
      "~~~",
      "</textarea>",
      "~~~",
      "",
      'See <img src="feed.png" alt="D">.',
    ].join("\n");
    const unclosedTitleRealFenceThenJs = [
      "# Heading",
      "",
      "<title>Unclosed",
      "",
      "~~~html",
      "</title>",
      "~~~",
      "",
      "~~~js",
      "const x = 1;",
      "~~~",
    ].join("\n");

    expect(looksLikeHtmlFragment(unclosedTitleRealFenceThenJs)).toBe(false);

    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Raw Text Later Fence RSS</title>
          <item>
            <guid>urn:rss:raw-text-four-tilde:1</guid>
            <title>Textarea Four Tilde</title>
            <description><![CDATA[${textareaThenFourTilde}]]></description>
          </item>
          <item>
            <guid>urn:rss:raw-text-four-tilde:2</guid>
            <title>Title Four Tilde</title>
            <description><![CDATA[${titleThenFourTilde}]]></description>
          </item>
          <item>
            <guid>urn:rss:raw-text-four-tilde:3</guid>
            <title>Title Backtick Tilde</title>
            <description><![CDATA[${titleThenBacktickTilde}]]></description>
          </item>
          <item>
            <guid>urn:rss:raw-text-four-tilde:4</guid>
            <title>Textarea Unclosed Fence After</title>
            <description><![CDATA[${textareaBeforeUnclosedFence}]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(
      rss,
      "http://fixture.almetia.test/assets/r26.rss.xml",
    );

    const md0 = parsed.entries[0]?.markdownBody ?? "";
    expect(md0).toContain(
      "See ![A](http://fixture.almetia.test/assets/feed.png).",
    );
    expect(md0).toContain("~~~~\n~~~\n~~~~");
    expect(scanCommonMarkImageOccurrences(md0).map((occ) => occ.url)).toEqual([
      "http://fixture.almetia.test/assets/feed.png",
    ]);

    const md1 = parsed.entries[1]?.markdownBody ?? "";
    expect(md1).toContain(
      "See ![B](http://fixture.almetia.test/assets/feed.png).",
    );
    expect(md1).toContain("~~~~\n~~~\n~~~~");
    expect(scanCommonMarkImageOccurrences(md1).map((occ) => occ.url)).toEqual([
      "http://fixture.almetia.test/assets/feed.png",
    ]);

    const md2 = parsed.entries[2]?.markdownBody ?? "";
    expect(md2).toContain(
      "See ![C](http://fixture.almetia.test/assets/feed.png).",
    );
    expect(md2).toContain("```\n~~~\n```");
    expect(scanCommonMarkImageOccurrences(md2).map((occ) => occ.url)).toEqual([
      "http://fixture.almetia.test/assets/feed.png",
    ]);

    const md3 = parsed.entries[3]?.markdownBody ?? "";
    expect(md3).toContain('See <img src="feed.png" alt="D">.');
    expect(scanCommonMarkImageOccurrences(md3)).toEqual([]);
  });

  test("escapes plain text as literal CommonMark without inserting backticks or code spans for ordinary ampersands and angle brackets", () => {
    const stock = escapePlainTextAsLiteralMarkdown("Stock A && Stock B");
    expect(stock).toBe("Stock A && Stock B");
    expect(micromark(stock, { allowDangerousHtml: true })).toBe(
      "<p>Stock A &amp;&amp; Stock B</p>",
    );

    const mixed = escapePlainTextAsLiteralMarkdown(
      "1 < 2 && 3 > 1 && a << b | List<Widget> | <script>alert(1)</script> | &#65; | <!-- hi --> | <42@example.com>",
    );
    expect(mixed).not.toContain("`");
    expect(micromark(mixed, { allowDangerousHtml: true })).toBe(
      "<p>1 &lt; 2 &amp;&amp; 3 &gt; 1 &amp;&amp; a &lt;&lt; b | List&lt;Widget&gt; | &lt;script&gt;alert(1)&lt;/script&gt; | &amp;#65; | &lt;!-- hi --&gt; | &lt;42@example.com&gt;</p>",
    );

    const entities = escapePlainTextAsLiteralMarkdown(
      "&copy; and &&copy; and <https://example.com>",
    );
    expect(entities).not.toContain("``");
    expect(micromark(entities, { allowDangerousHtml: true })).toBe(
      "<p><code>&amp;</code>copy; and &amp;<code>&amp;</code>copy; and <code>&lt;</code>https://example.com&gt;</p>",
    );
  });

  test("unwraps balanced HTML wrappers with blank lines after picture or img without swallowing Markdown headings", () => {
    const figureBlankAfterPicture = [
      "# Heading",
      "",
      '<figure><picture><img src="p.png" alt="Figure"></picture>',
      "",
      "</figure>",
    ].join("\n");
    const figureBlankBeforeCaption = [
      "# Heading",
      "",
      '<figure><img src="p.png" alt="B">',
      "",
      "<figcaption>Caption</figcaption>",
      "</figure>",
    ].join("\n");
    const divBlankAfterImg = [
      "# Heading",
      "",
      '<div><img src="p.png" alt="C">',
      "",
      "</div>",
    ].join("\n");
    const contiguousBlankAfterPicture = [
      "# Heading",
      "",
      "<p>Lead</p>",
      '<figure><picture><img src="p.png" alt="D"></picture>',
      "",
      "</figure>",
    ].join("\n");
    const divImgBeforeMarkdownHeading = [
      "# Heading",
      "",
      '<div><img src="p.png" alt="E">',
      "",
      "# Keep Heading",
      "",
      "</div>",
    ].join("\n");

    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Blank After Picture RSS</title>
          <item>
            <guid>urn:rss:blank-after-pic:1</guid>
            <title>Figure Blank After Picture</title>
            <description><![CDATA[${figureBlankAfterPicture}]]></description>
          </item>
          <item>
            <guid>urn:rss:blank-after-pic:2</guid>
            <title>Figure Blank Before Caption</title>
            <description><![CDATA[${figureBlankBeforeCaption}]]></description>
          </item>
          <item>
            <guid>urn:rss:blank-after-pic:3</guid>
            <title>Div Blank After Img</title>
            <description><![CDATA[${divBlankAfterImg}]]></description>
          </item>
          <item>
            <guid>urn:rss:blank-after-pic:4</guid>
            <title>Contiguous Blank After Picture</title>
            <description><![CDATA[${contiguousBlankAfterPicture}]]></description>
          </item>
          <item>
            <guid>urn:rss:blank-after-pic:5</guid>
            <title>Div Img Before Markdown Heading</title>
            <description><![CDATA[${divImgBeforeMarkdownHeading}]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(rss, "https://example.com/r27.rss.xml");

    const md0 = parsed.entries[0]?.markdownBody ?? "";
    expect(md0).toBe("# Heading\n\n![Figure](https://example.com/p.png)");
    expect(scanCommonMarkImageOccurrences(md0).map((occ) => occ.url)).toEqual([
      "https://example.com/p.png",
    ]);

    const md1 = parsed.entries[1]?.markdownBody ?? "";
    expect(md1).toBe("# Heading\n\n![B](https://example.com/p.png)\n\nCaption");
    expect(scanCommonMarkImageOccurrences(md1).map((occ) => occ.url)).toEqual([
      "https://example.com/p.png",
    ]);

    const md2 = parsed.entries[2]?.markdownBody ?? "";
    expect(md2).toBe("# Heading\n\n![C](https://example.com/p.png)");
    expect(scanCommonMarkImageOccurrences(md2).map((occ) => occ.url)).toEqual([
      "https://example.com/p.png",
    ]);

    const md3 = parsed.entries[3]?.markdownBody ?? "";
    expect(md3).toBe("# Heading\n\nLead\n\n![D](https://example.com/p.png)");
    expect(scanCommonMarkImageOccurrences(md3).map((occ) => occ.url)).toEqual([
      "https://example.com/p.png",
    ]);

    const md4 = parsed.entries[4]?.markdownBody ?? "";
    expect(md4).toContain("# Keep Heading");
    expect(scanCommonMarkImageOccurrences(md4).map((occ) => occ.url)).toEqual([
      "https://example.com/p.png",
    ]);
  });

  test("preserves literal fence-like lines inside later closed fences without blocking raw-text HTML close tags", () => {
    const titleThenLiteralInFence = [
      "# Heading",
      "",
      "<title>Metadata",
      "",
      "~~~",
      "",
      "</title>",
      "",
      'See <img src="p.png" alt="Figure">.',
      "",
      "~~~",
      "~~~literal",
      "~~~",
    ].join("\n");
    const infoTitleThenLiteralInFence = titleThenLiteralInFence
      .replace("~~~\n\n</title>", "~~~html\n\n</title>")
      .replace('alt="Figure"', 'alt="B"');
    const fourTildeLiteralInFence = [
      "# Heading",
      "",
      "<title>Metadata",
      "",
      "~~~",
      "",
      "</title>",
      "",
      'See <img src="p.png" alt="C">.',
      "",
      "~~~~",
      "~~~~literal",
      "~~~~",
    ].join("\n");
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Literal In Later Fence RSS</title>
          <item>
            <guid>urn:rss:literal-later-fence:1</guid>
            <title>Literal Tilde Inside Fence</title>
            <description><![CDATA[${titleThenLiteralInFence}]]></description>
          </item>
          <item>
            <guid>urn:rss:literal-later-fence:2</guid>
            <title>Info Title Literal Inside Fence</title>
            <description><![CDATA[${infoTitleThenLiteralInFence}]]></description>
          </item>
          <item>
            <guid>urn:rss:literal-later-fence:3</guid>
            <title>Four Tilde Literal Inside Fence</title>
            <description><![CDATA[${fourTildeLiteralInFence}]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(rss, "https://example.com/r27.rss.xml");

    const md0 = parsed.entries[0]?.markdownBody ?? "";
    expect(md0).toContain("See ![Figure](https://example.com/p.png).");
    expect(md0).toContain("~~~\n~~~literal\n~~~");
    expect(scanCommonMarkImageOccurrences(md0).map((occ) => occ.url)).toEqual([
      "https://example.com/p.png",
    ]);

    const md1 = parsed.entries[1]?.markdownBody ?? "";
    expect(md1).toContain("See ![B](https://example.com/p.png).");
    expect(md1).toContain("~~~\n~~~literal\n~~~");
    expect(scanCommonMarkImageOccurrences(md1).map((occ) => occ.url)).toEqual([
      "https://example.com/p.png",
    ]);

    const md2 = parsed.entries[2]?.markdownBody ?? "";
    expect(md2).toContain("See ![C](https://example.com/p.png).");
    expect(md2).toContain("~~~~\n~~~~literal\n~~~~");
    expect(scanCommonMarkImageOccurrences(md2).map((occ) => occ.url)).toEqual([
      "https://example.com/p.png",
    ]);
  });

  test("preserves tight-list fenced code blocks without inserting blank lines or bare list markers", () => {
    const tightListFence = [
      "- first",
      "- ~~~",
      "  code",
      "  ~~~",
      "- last",
    ].join("\n");
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Tight List Fence RSS</title>
          <item>
            <guid>urn:rss:tight-list-fence:1</guid>
            <title>Tight List Fence</title>
            <description><![CDATA[${tightListFence}]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(rss, "https://example.com/r27.rss.xml");
    const md = parsed.entries[0]?.markdownBody ?? "";
    expect(md).toBe(tightListFence);
    expect(micromark(md, { allowDangerousHtml: true })).toBe(
      micromark(tightListFence, { allowDangerousHtml: true }),
    );
  });

  test("preserves Markdown headings inside picture and leading div HTML wrappers while keeping images rehostable", () => {
    const pictureWithHeading = [
      "# Top",
      "",
      '<picture><img src="p.png" alt="Figure">',
      "",
      "# Keep Heading",
      "",
      "</picture>",
    ].join("\n");
    const leadingDivWithHeading = [
      '<div><img src="p.png" alt="Figure">',
      "",
      "# Keep Heading",
      "",
      "</div>",
    ].join("\n");
    const nestedFigurePictureWithHeading = [
      "# Top",
      "",
      '<figure><picture><img src="p.png" alt="Figure">',
      "",
      "# Keep Heading",
      "",
      "</picture></figure>",
    ].join("\n");

    expect(looksLikeHtmlFragment(leadingDivWithHeading)).toBe(false);

    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Mixed HTML Heading RSS</title>
          <link>https://example.test/base/</link>
          <item>
            <guid>urn:rss:mixed-html-heading:1</guid>
            <title>Picture With Heading</title>
            <description><![CDATA[${pictureWithHeading}]]></description>
          </item>
          <item>
            <guid>urn:rss:mixed-html-heading:2</guid>
            <title>Leading Div With Heading</title>
            <description><![CDATA[${leadingDivWithHeading}]]></description>
          </item>
          <item>
            <guid>urn:rss:mixed-html-heading:3</guid>
            <title>Nested Figure Picture With Heading</title>
            <description><![CDATA[${nestedFigurePictureWithHeading}]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(rss, "https://example.test/base/feed.xml");
    for (const entry of parsed.entries) {
      const html = micromark(entry.markdownBody, { allowDangerousHtml: true });
      expect(html).toContain("<h1>Keep Heading</h1>");
      expect(html).toContain(
        '<img src="https://example.test/base/p.png" alt="Figure"',
      );
      expect(
        scanCommonMarkImageOccurrences(entry.markdownBody).map((o) => o.url),
      ).toEqual(["https://example.test/base/p.png"]);
    }
  });

  test("breaks out of preceding Type 6 HTML blocks when converting images on later lines", () => {
    const laterLineImg = [
      "# Top",
      "",
      "<div>",
      '<img src="p.png" alt="Figure">',
      "",
      "# Keep Heading",
      "",
      "</div>",
    ].join("\n");
    const laterLinePicture = [
      "# Top",
      "",
      "<div>",
      '<picture><img src="p.png" alt="Figure"></picture>',
      "",
      "# Keep Heading",
      "",
      "</div>",
    ].join("\n");
    const multiLinePrefixImg = [
      "# Top",
      "",
      "<div>",
      "<p>Intro</p>",
      '<img src="p.png" alt="Figure">',
      "",
      "# Keep Heading",
      "",
      "</div>",
    ].join("\n");
    const quotedLaterLineImg = [
      "# Top",
      "",
      "> <div>",
      '> <img src="p.png" alt="Figure">',
      "> ",
      "> # Keep Heading",
      "> ",
      "> </div>",
    ].join("\n");

    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Later Line HTML Flow RSS</title>
          <link>https://example.test/base/</link>
          <item>
            <guid>urn:rss:later-line-html:1</guid>
            <title>Later Line Img</title>
            <description><![CDATA[${laterLineImg}]]></description>
          </item>
          <item>
            <guid>urn:rss:later-line-html:2</guid>
            <title>Later Line Picture</title>
            <description><![CDATA[${laterLinePicture}]]></description>
          </item>
          <item>
            <guid>urn:rss:later-line-html:3</guid>
            <title>Multi Line Prefix Img</title>
            <description><![CDATA[${multiLinePrefixImg}]]></description>
          </item>
          <item>
            <guid>urn:rss:later-line-html:4</guid>
            <title>Quoted Later Line Img</title>
            <description><![CDATA[${quotedLaterLineImg}]]></description>
          </item>
        </channel>
      </rss>`;
    const parsed = parseFeedDocument(rss, "https://example.test/base/feed.xml");
    for (const entry of parsed.entries) {
      const html = micromark(entry.markdownBody, { allowDangerousHtml: true });
      expect(html).toContain("<h1>Keep Heading</h1>");
      expect(html).toContain(
        '<img src="https://example.test/base/p.png" alt="Figure"',
      );
      expect(
        scanCommonMarkImageOccurrences(entry.markdownBody).map((o) => o.url),
      ).toEqual(["https://example.test/base/p.png"]);
    }
  });

  test("resolves relative Markdown image URLs against RSS channel link and Atom xml:base while leaving code, non-HTTP schemes, and explicit text untouched", () => {
    const rssBody = [
      "# Top",
      "",
      "![Figure](figures/p.png)",
      "",
      "![Ref][r]",
      "",
      "![Root](/assets/root.png)",
      "",
      "![Proto](//cdn.example.test/proto.png)",
      "",
      "![Js](javascript:alert(1))",
      "",
      "![Frag](#section)",
      "",
      "```md",
      "![Code](figures/code.png)",
      "```",
      "",
      '[r]: figures/ref.png "Ref Title"',
    ].join("\n");
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">
        <channel>
          <title>Relative Markdown RSS</title>
          <link>https://example.test/base/</link>
          <item>
            <guid>urn:rss:rel-md:1</guid>
            <title>Relative Markdown Entry</title>
            <media:content url="https://example.test/base/figures/p.png" medium="image" />
            <description><![CDATA[${rssBody}]]></description>
          </item>
        </channel>
      </rss>`;
    const parsedRss = parseFeedDocument(rss, "https://other.test/feed.xml");
    const rssMd = parsedRss.entries[0]?.markdownBody ?? "";
    expect(rssMd).toContain(
      "![Figure](https://example.test/base/figures/p.png)",
    );
    expect(rssMd).toContain(
      '[r]: https://example.test/base/figures/ref.png "Ref Title"',
    );
    expect(rssMd).toContain("![Root](https://example.test/assets/root.png)");
    expect(rssMd).toContain("![Proto](https://cdn.example.test/proto.png)");
    expect(rssMd).toContain("![Js](javascript:alert(1))");
    expect(rssMd).toContain("![Frag](#section)");
    expect(rssMd).toContain("![Code](figures/code.png)");
    expect(
      rssMd.startsWith("![](https://example.test/base/figures/p.png)"),
    ).toBe(false);
    expect(scanCommonMarkImageOccurrences(rssMd).map((o) => o.url)).toEqual([
      "https://example.test/base/figures/p.png",
      "https://example.test/base/figures/ref.png",
      "https://example.test/assets/root.png",
      "https://cdn.example.test/proto.png",
    ]);

    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom" xml:base="https://example.test/base/">
        <title>Relative Markdown Atom</title>
        <entry>
          <id>urn:atom:rel-md:1</id>
          <title>Untyped Markdown</title>
          <content><![CDATA[# Top

![Figure](figures/p.png)]]></content>
        </entry>
        <entry>
          <id>urn:atom:rel-md:2</id>
          <title>Typed Markdown</title>
          <content type="text/markdown"><![CDATA[# Top

![Figure](figures/p.png)]]></content>
        </entry>
        <entry>
          <id>urn:atom:rel-md:3</id>
          <title>Explicit Plain Text</title>
          <content type="text"><![CDATA[![Literal](figures/p.png)]]></content>
        </entry>
      </feed>`;
    const parsedAtom = parseFeedDocument(atom, "https://other.test/atom.xml");
    expect(parsedAtom.entries[0]?.markdownBody).toBe(
      "# Top\n\n![Figure](https://example.test/base/figures/p.png)",
    );
    expect(parsedAtom.entries[1]?.markdownBody).toBe(
      "# Top\n\n![Figure](https://example.test/base/figures/p.png)",
    );
    expect(parsedAtom.entries[2]?.bodyFormat).toBe("text");
    expect(parsedAtom.entries[2]?.markdownBody).toBe(
      "![Literal](figures/p.png)",
    );
  });

  test("converts 4-space and tab indented HTML images inside mixed HTML wrappers without turning them into indented code blocks", () => {
    const fourSpaceImg = [
      "<div>",
      '    <img src="p.png" alt="Figure">',
      "",
      "# Keep Heading",
      "",
      "</div>",
    ].join("\n");
    const tabImg = [
      "<div>",
      '\t<img src="p.png" alt="Figure">',
      "",
      "# Keep Heading",
      "",
      "</div>",
    ].join("\n");
    const indentedFigure = [
      "<div>",
      "    <figure>",
      '        <img src="p.png" alt="Figure">',
      "        <figcaption>Caption line</figcaption>",
      "    </figure>",
      "",
      "# Keep Heading",
      "",
      "</div>",
    ].join("\n");
    const twoIndentedImgs = [
      "<div>",
      '    <img src="p.png" alt="First">',
      '    <img src="q.png" alt="Second">',
      "",
      "# Keep Heading",
      "",
      "</div>",
    ].join("\n");
    const listIndentedDivImg = [
      "10. item",
      "",
      "    <div>",
      '        <img src="p.png" alt="Figure">',
      "",
      "    # Keep Heading",
      "",
      "    </div>",
    ].join("\n");
    const realIndentedCode = [
      "# Keep Heading",
      "",
      '    <img src="code.png" alt="Code">',
    ].join("\n");

    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
        <channel>
          <title>Indented Mixed HTML RSS</title>
          <item>
            <guid>urn:rss:indented-mixed:1</guid>
            <title>Four Space Img</title>
            <content:encoded><![CDATA[${fourSpaceImg}]]></content:encoded>
          </item>
          <item>
            <guid>urn:rss:indented-mixed:2</guid>
            <title>Tab Img</title>
            <content:encoded><![CDATA[${tabImg}]]></content:encoded>
          </item>
          <item>
            <guid>urn:rss:indented-mixed:3</guid>
            <title>Indented Figure</title>
            <content:encoded><![CDATA[${indentedFigure}]]></content:encoded>
          </item>
          <item>
            <guid>urn:rss:indented-mixed:4</guid>
            <title>Two Indented Imgs</title>
            <content:encoded><![CDATA[${twoIndentedImgs}]]></content:encoded>
          </item>
          <item>
            <guid>urn:rss:indented-mixed:5</guid>
            <title>List Indented Div Img</title>
            <content:encoded><![CDATA[${listIndentedDivImg}]]></content:encoded>
          </item>
          <item>
            <guid>urn:rss:indented-mixed:6</guid>
            <title>Real Indented Code</title>
            <content:encoded><![CDATA[${realIndentedCode}]]></content:encoded>
          </item>
        </channel>
      </rss>`;
    const parsedRss = parseFeedDocument(
      rss,
      "https://example.test/base/feed.xml",
    );
    for (const idx of [0, 1, 2, 4]) {
      const md = parsedRss.entries[idx]?.markdownBody ?? "";
      const html = micromark(md, { allowDangerousHtml: true });
      expect(html).toContain("<h1>Keep Heading</h1>");
      expect(html).toContain(
        '<img src="https://example.test/base/p.png" alt="Figure"',
      );
      expect(html).not.toContain("<code>![Figure]");
      expect(scanCommonMarkImageOccurrences(md).map((o) => o.url)).toEqual([
        "https://example.test/base/p.png",
      ]);
    }
    const figureHtml = micromark(parsedRss.entries[2]?.markdownBody ?? "", {
      allowDangerousHtml: true,
    });
    expect(figureHtml).toContain("<p>Caption line</p>");
    expect(figureHtml).not.toContain("<code>Caption line");

    const twoMd = parsedRss.entries[3]?.markdownBody ?? "";
    expect(scanCommonMarkImageOccurrences(twoMd).map((o) => o.url)).toEqual([
      "https://example.test/base/p.png",
      "https://example.test/base/q.png",
    ]);

    const codeMd = parsedRss.entries[5]?.markdownBody ?? "";
    expect(scanCommonMarkImageOccurrences(codeMd)).toEqual([]);

    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Indented Mixed HTML Atom</title>
        <entry>
          <id>urn:atom:indented-mixed:1</id>
          <title>Untyped Indented Img</title>
          <content><![CDATA[${fourSpaceImg}]]></content>
        </entry>
      </feed>`;
    const parsedAtom = parseFeedDocument(
      atom,
      "https://example.test/base/atom.xml",
    );
    const atomMd = parsedAtom.entries[0]?.markdownBody ?? "";
    const atomHtml = micromark(atomMd, { allowDangerousHtml: true });
    expect(atomHtml).toContain("<h1>Keep Heading</h1>");
    expect(atomHtml).toContain(
      '<img src="https://example.test/base/p.png" alt="Figure"',
    );
    expect(scanCommonMarkImageOccurrences(atomMd).map((o) => o.url)).toEqual([
      "https://example.test/base/p.png",
    ]);
  });

  test("resolves xml:base on Atom XHTML content wrapper div and nested XHTML elements", () => {
    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Atom XHTML xml:base Feed</title>
        <entry>
          <id>urn:atom:xhtml-base:1</id>
          <title>Wrapper Div Base</title>
          <content type="xhtml">
            <div xmlns="http://www.w3.org/1999/xhtml" xml:base="assets/"><img src="p.png" alt="Figure"/></div>
          </content>
        </entry>
        <entry>
          <id>urn:atom:xhtml-base:2</id>
          <title>Chained And Nested Base</title>
          <content type="xhtml" xml:base="blog/">
            <div xmlns="http://www.w3.org/1999/xhtml" xml:base="assets/">
              <p><img src="outer.png" alt="Outer"/></p>
              <section xml:base="nested/">
                <picture>
                  <source srcset="hi-2x.png 2x"/>
                  <img src="inner.png" alt="Inner"/>
                </picture>
                <p><a href="guide.html">Guide</a></p>
              </section>
            </div>
          </content>
        </entry>
        <entry>
          <id>urn:atom:xhtml-base:3</id>
          <title>Summary Wrapper Div Base</title>
          <summary type="xhtml">
            <div xmlns="http://www.w3.org/1999/xhtml" xml:base="thumbs/"><img src="thumb.png" alt="Thumb"/></div>
          </summary>
        </entry>
      </feed>`;
    const parsed = parseFeedDocument(atom, "https://example.test/feed.xml");
    expect(parsed.entries[0]?.markdownBody).toBe(
      "![Figure](https://example.test/assets/p.png)",
    );
    expect(parsed.entries[1]?.markdownBody).toContain(
      "![Outer](https://example.test/blog/assets/outer.png)",
    );
    expect(parsed.entries[1]?.markdownBody).toContain(
      "![Inner](https://example.test/blog/assets/nested/hi-2x.png)",
    );
    expect(parsed.entries[1]?.markdownBody).toContain(
      "[Guide](https://example.test/blog/assets/nested/guide.html)",
    );
    expect(parsed.entries[2]?.markdownBody).toBe(
      "![Thumb](https://example.test/thumbs/thumb.png)",
    );
  });

  test("converts namespace-prefixed Atom XHTML elements and resolves xml:base identically to default-namespace XHTML", () => {
    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Prefixed XHTML Atom</title>
        <entry>
          <id>urn:atom:prefixed-xhtml:1</id>
          <title>Prefixed Image</title>
          <content type="xhtml"><h:div xmlns:h="http://www.w3.org/1999/xhtml" xml:base="assets/"><h:img src="p.png" alt="Figure"/></h:div></content>
        </entry>
        <entry>
          <id>urn:atom:prefixed-xhtml:2</id>
          <title>Rich Prefixed XHTML</title>
          <content type="xhtml">
            <h:div xmlns:h="http://www.w3.org/1999/xhtml" xml:base="assets/">
              <h:h2>Overview</h:h2>
              <h:script>alert(1)</h:script>
              <h:section xml:base="nested/">
                <h:picture>
                  <h:source srcset="hi-2x.png 2x"/>
                  <h:img src="fallback.png" alt="Hero"/>
                </h:picture>
                <h:p>Read <h:a href="guide.html">Guide</h:a></h:p>
              </h:section>
              <h:pre><h:code>&lt;img src="code.png"/&gt;</h:code></h:pre>
              <custom:img xmlns:custom="https://example.test/custom" src="foreign.png" alt="Foreign"/>
            </h:div>
          </content>
        </entry>
        <entry>
          <id>urn:atom:prefixed-xhtml:3</id>
          <title>Prefixed Summary</title>
          <summary type="xhtml"><x:div xmlns:x="http://www.w3.org/1999/xhtml" xml:base="thumbs/"><x:img src="t.png" alt="Thumb"/></x:div></summary>
        </entry>
      </feed>`;
    const parsed = parseFeedDocument(atom, "https://example.test/feed.atom");
    expect(parsed.entries[0]?.markdownBody).toBe(
      "![Figure](https://example.test/assets/p.png)",
    );
    const richMd = parsed.entries[1]?.markdownBody ?? "";
    expect(richMd).toContain("## Overview");
    expect(richMd).not.toContain("alert(1)");
    expect(richMd).toContain(
      "![Hero](https://example.test/assets/nested/hi-2x.png)",
    );
    expect(richMd).toContain(
      "[Guide](https://example.test/assets/nested/guide.html)",
    );
    expect(richMd).toContain('<img src="code.png"/>');
    expect(richMd).not.toContain("foreign.png");
    expect(scanCommonMarkImageOccurrences(richMd).map((o) => o.url)).toEqual([
      "https://example.test/assets/nested/hi-2x.png",
    ]);
    expect(parsed.entries[2]?.markdownBody).toBe(
      "![Thumb](https://example.test/thumbs/t.png)",
    );
  });

  test("drops foreign-namespace elements inside Atom XHTML including unprefixed default-namespace foreign img elements", () => {
    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Foreign Namespace Atom</title>
        <entry>
          <id>urn:atom:foreign-ns:1</id>
          <title>Foreign Default NS Img</title>
          <content type="xhtml"><h:div xmlns:h="http://www.w3.org/1999/xhtml"><img xmlns="urn:foreign" src="p.png" alt="A"/></h:div></content>
        </entry>
        <entry>
          <id>urn:atom:foreign-ns:2</id>
          <title>Foreign Subtree And Visible Sibling</title>
          <content type="xhtml"><h:div xmlns:h="http://www.w3.org/1999/xhtml"><widget xmlns="urn:foreign"><img src="nested.png" alt="B"/></widget><h:p>Visible</h:p></h:div></content>
        </entry>
        <entry>
          <id>urn:atom:foreign-ns:3</id>
          <title>Only Foreign Child</title>
          <content type="xhtml"><widget xmlns="urn:foreign"><img src="only.png" alt="C"/></widget></content>
        </entry>
      </feed>`;
    const parsed = parseFeedDocument(atom, "https://example.test/feed.atom");
    expect(parsed.entries[0]?.markdownBody).toBe("");
    expect(
      scanCommonMarkImageOccurrences(parsed.entries[0]?.markdownBody ?? ""),
    ).toEqual([]);
    expect(parsed.entries[1]?.markdownBody).toBe("Visible");
    expect(
      scanCommonMarkImageOccurrences(parsed.entries[1]?.markdownBody ?? ""),
    ).toEqual([]);
    expect(parsed.entries[2]?.markdownBody).toBe("");
    expect(
      scanCommonMarkImageOccurrences(parsed.entries[2]?.markdownBody ?? ""),
    ).toEqual([]);
  });

  test("drops empty-namespace and Atom-namespace img elements inside Atom XHTML content", () => {
    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Non-XHTML Namespace Atom</title>
        <entry>
          <id>urn:atom:non-xhtml:1</id>
          <title>Empty Namespace Img</title>
          <content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><img xmlns="" src="p.png" alt="A"/></div></content>
        </entry>
        <entry>
          <id>urn:atom:non-xhtml:2</id>
          <title>Atom Namespace Img</title>
          <content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><img xmlns="http://www.w3.org/2005/Atom" src="p.png" alt="A"/></div></content>
        </entry>
        <entry>
          <id>urn:atom:non-xhtml:3</id>
          <title>Inherited Atom Namespace Img Inside Prefixed XHTML Wrapper</title>
          <content type="xhtml"><h:div xmlns:h="http://www.w3.org/1999/xhtml"><img src="p.png" alt="A"/><h:img src="real.png" alt="Real"/></h:div></content>
        </entry>
      </feed>`;
    const parsed = parseFeedDocument(atom, "https://example.test/feed.xml");
    expect(parsed.entries[0]?.markdownBody).toBe("");
    expect(
      scanCommonMarkImageOccurrences(parsed.entries[0]?.markdownBody ?? ""),
    ).toEqual([]);
    expect(parsed.entries[1]?.markdownBody).toBe("");
    expect(
      scanCommonMarkImageOccurrences(parsed.entries[1]?.markdownBody ?? ""),
    ).toEqual([]);
    expect(parsed.entries[2]?.markdownBody).toBe(
      "![Real](https://example.test/real.png)",
    );
    expect(
      scanCommonMarkImageOccurrences(parsed.entries[2]?.markdownBody ?? "").map(
        (o) => o.url,
      ),
    ).toEqual(["https://example.test/real.png"]);
  });

  test("discards invalid srcset candidates in RSS HTML and Atom XHTML and falls back to img src", () => {
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
        <channel>
          <title>Invalid Srcset RSS</title>
          <item>
            <title>Fallback</title>
            <guid>urn:rss:invalid-srcset:1</guid>
            <content:encoded><![CDATA[<p><img src="https://images.example.test/real.png" srcset="https://images.example.test/missing.png 4x 640w" alt="Figure"></p><p><img srcset="https://images.example.test/half.png .5x" alt="Half"></p><p><img src="https://images.example.test/real-default.png" srcset="https://images.example.test/missing.png .5x" alt="Default"></p><p><img src="https://images.example.test/placeholder.png" data-srcset="https://images.example.test/lazy-figure.png .5x" alt="Lazy"></p><p><img src="https://images.example.test/pixel.gif" srcset="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7 .5x" data-srcset="https://images.example.test/lazy-after-data.png .5x" alt="LazyData"></p>]]></content:encoded>
          </item>
        </channel>
      </rss>`;
    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Invalid Srcset Atom</title>
        <entry>
          <id>urn:atom:invalid-srcset:1</id>
          <title>Atom XHTML Fallback</title>
          <content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p><img src="real.png" srcset="missing.png 4x 640w" alt="Figure"/></p><p><img srcset="half.png .5x" alt="Half"/></p><p><img src="real-default.png" srcset="missing.png .5x" alt="Default"/></p><p><img src="placeholder.png" data-lazy-srcset="lazy-figure.png .5x" alt="Lazy"/></p><p><img src="pixel.gif" srcset="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7 .5x" data-lazy-srcset="lazy-after-data.png .5x" alt="LazyData"/></p></div></content>
        </entry>
      </feed>`;

    const parsedRss = parseFeedDocument(rss, "https://images.example.test/rss");
    const parsedAtom = parseFeedDocument(
      atom,
      "https://images.example.test/atom",
    );
    expect(parsedRss.entries[0]?.markdownBody).toBe(
      "![Figure](https://images.example.test/real.png)\n\n![Half](https://images.example.test/half.png)\n\n![Default](https://images.example.test/real-default.png)\n\n![Lazy](https://images.example.test/lazy-figure.png)\n\n![LazyData](https://images.example.test/lazy-after-data.png)",
    );
    expect(parsedAtom.entries[0]?.markdownBody).toBe(
      "![Figure](https://images.example.test/real.png)\n\n![Half](https://images.example.test/half.png)\n\n![Default](https://images.example.test/real-default.png)\n\n![Lazy](https://images.example.test/lazy-figure.png)\n\n![LazyData](https://images.example.test/lazy-after-data.png)",
    );
  });

  test("does not duplicate media:content images that match an alternate src or srcset candidate of an emitted body image", () => {
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:media="http://search.yahoo.com/mrss/">
        <channel>
          <title>Travel Notes</title>
          <link>https://travelnotes.example.test</link>
          <item>
            <title>Lisbon</title>
            <link>https://travelnotes.example.test/lisbon</link>
            <guid>urn:rss:srcset-dedup:1</guid>
            <content:encoded><![CDATA[<p>Intro paragraph.</p><figure><img src="https://files.example.test/tram.jpg?w=1024" alt="Tram 28" srcset="https://files.example.test/tram.jpg?w=1024 1024w, https://files.example.test/tram.jpg?w=2048 2048w, https://files.example.test/tram.jpg?w=300 300w" /></figure><p>Closing.</p>]]></content:encoded>
            <media:content url="https://files.example.test/tram.jpg?w=1024" medium="image" />
            <media:content url="https://files.example.test/separate-banner.jpg" medium="image" />
          </item>
          <item>
            <title>Mixed Markdown Srcset</title>
            <link>https://travelnotes.example.test/mixed</link>
            <guid>urn:rss:srcset-dedup:2</guid>
            <description><![CDATA[# Heading

<img src="https://files.example.test/tram.jpg?w=1024" srcset="https://files.example.test/tram.jpg?w=1024 1024w, https://files.example.test/tram.jpg?w=2048 2048w" alt="Tram 28" />]]></description>
            <media:content url="https://files.example.test/tram.jpg?w=1024" medium="image" />
          </item>
        </channel>
      </rss>`;

    const parsedRss = parseFeedDocument(
      rss,
      "https://travelnotes.example.test/feed.xml",
    );
    expect(
      scanCommonMarkImageOccurrences(
        parsedRss.entries[0]?.markdownBody ?? "",
      ).map((occ) => occ.url),
    ).toEqual([
      "https://files.example.test/separate-banner.jpg",
      "https://files.example.test/tram.jpg?w=2048",
    ]);
    expect(
      scanCommonMarkImageOccurrences(
        parsedRss.entries[1]?.markdownBody ?? "",
      ).map((occ) => occ.url),
    ).toEqual(["https://files.example.test/tram.jpg?w=2048"]);
  });

  test("converts inline HTML and plain prose inside pretty-printed RSS and Atom entries while keeping explicit 4-space indented code blocks", () => {
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Pod</title>
          <link>https://pod.example.com/</link>
          <item>
            <title>Pretty Plain</title>
            <link>https://pod.example.com/ep1</link>
            <guid>ep1</guid>
            <description>
              In this episode we talk about Rust and WebAssembly.
            </description>
          </item>
          <item>
            <title>Pretty Inline HTML</title>
            <link>https://pod.example.com/ep2</link>
            <guid>ep2</guid>
            <description>
              Read the &lt;a href="https://pod.example.com/notes"&gt;show notes&lt;/a&gt; for links.
            </description>
          </item>
          <item>
            <title>Pretty CDATA Inline HTML</title>
            <link>https://pod.example.com/ep3</link>
            <guid>ep3</guid>
            <description>
              <![CDATA[Read the <a href="https://pod.example.com/notes">show notes</a> for links.]]>
            </description>
          </item>
          <item>
            <title>Pretty CDATA Multiline Inline HTML</title>
            <link>https://pod.example.com/ep4</link>
            <guid>ep4</guid>
            <description>
              <![CDATA[
                Read the <a href="https://pod.example.com/notes">show notes</a> for links.
              ]]>
            </description>
          </item>
        </channel>
      </rss>`;

    const parsedRss = parseFeedDocument(rss, "https://pod.example.com/rss.xml");
    expect(parsedRss.entries[0]?.markdownBody).toBe(
      "In this episode we talk about Rust and WebAssembly.",
    );
    expect(parsedRss.entries[1]?.markdownBody).toBe(
      "Read the [show notes](https://pod.example.com/notes) for links.",
    );
    expect(parsedRss.entries[2]?.markdownBody).toBe(
      "Read the [show notes](https://pod.example.com/notes) for links.",
    );
    expect(parsedRss.entries[3]?.markdownBody).toBe(
      "Read the [show notes](https://pod.example.com/notes) for links.",
    );

    const atom = `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Notes</title>
        <entry>
          <id>urn:atom:pretty:1</id>
          <title>Pretty Atom Summary</title>
          <link href="https://notes.example.com/post1"/>
          <summary>
            Check out &lt;a href="https://example.com/post"&gt;this post&lt;/a&gt;
          </summary>
        </entry>
        <entry>
          <id>urn:atom:pretty:2</id>
          <title>Pretty Atom Text</title>
          <link href="https://notes.example.com/post2"/>
          <summary type="text">
            Plain words only
          </summary>
        </entry>
      </feed>`;

    const parsedAtom = parseFeedDocument(
      atom,
      "https://notes.example.com/atom.xml",
    );
    expect(parsedAtom.entries[0]?.markdownBody).toBe(
      "Check out [this post](https://example.com/post)",
    );
    expect(parsedAtom.entries[1]?.markdownBody).toBe("Plain words only");
    expect(
      looksLikeHtmlFragment(
        '\n        Check out <a href="https://example.com/post">this post</a>\n      ',
      ),
    ).toBe(true);
    expect(looksLikeHtmlFragment('    <img src="p.png" alt="Figure">')).toBe(
      false,
    );
  });
});
