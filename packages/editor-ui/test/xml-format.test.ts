import { describe, expect, it } from 'vitest';
import { formatXml, highlightXmlLine, xmlFoldRanges } from '../src/xml-format.js';

describe('XML display helpers', () => {
  it('highlights tags, attributes and text while escaping untrusted content', () => {
    const html = highlightXmlLine('<system xmlns="urn:example"><hostname>sr1</hostname></system>');
    expect(html).toContain('<span class="tok-tag">system</span>');
    expect(html).toContain('<span class="tok-attr"> xmlns=&quot;urn:example&quot;</span>');
    expect(html).toContain('<span class="tok-tag">hostname</span>');
    expect(highlightXmlLine('<x><script>alert(1)</script></x>')).not.toContain('<script>');
    expect(highlightXmlLine('<x>&lt;script&gt;alert(1)&lt;/script&gt;</x>')).not.toContain('<script>');
  });

  it('computes nested fold ranges and ignores self-closing / single-line leaves', () => {
    const xml = formatXml('<rpc-reply><data><system><hostname>sr1</hostname><net><mtu>1500</mtu></net></system></data></rpc-reply>');
    const ranges = xmlFoldRanges(xml);
    const lines = xml.split('\n');
    expect(ranges.size).toBeGreaterThanOrEqual(3);
    for (const [start, end] of ranges) {
      expect(start).toBeLessThan(end);
      expect(lines[start - 1]).toContain('<');
      expect(lines[end - 1]).toContain('</');
    }
    expect([...ranges.values()].some(end => lines[end - 1]!.includes('</rpc-reply>'))).toBe(true);
    expect(xmlFoldRanges('<a><b/></a>').size).toBe(0);
  });
});
