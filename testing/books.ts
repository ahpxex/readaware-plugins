/**
 * Books for a test's library, written on the fly: a small valid EPUB 3 with
 * the title, author and chapters a test names, so the repository carries no
 * book files and every fixture is free to use.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scratchDir } from "./scratch";

export interface BookSpec {
  title: string;
  author: string;
  /** BCP-47; English by default. */
  language?: string;
  /** Each chapter's heading and paragraphs. */
  chapters: { title: string; paragraphs: string[] }[];
}

const escape = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Writes `spec` as an EPUB in a fresh scratch directory and returns its path. */
export function makeBook(spec: BookSpec): string {
  const language = spec.language ?? "en";
  const root = scratchDir("readaware-book-");
  const content = join(root, "content");
  mkdirSync(join(content, "META-INF"), { recursive: true });
  mkdirSync(join(content, "OEBPS"), { recursive: true });
  writeFileSync(join(content, "mimetype"), "application/epub+zip");
  writeFileSync(
    join(content, "META-INF/container.xml"),
    `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`,
  );
  const chapters = spec.chapters.map((chapter, index) => ({ ...chapter, file: `chapter-${index + 1}.xhtml` }));
  for (const chapter of chapters) {
    writeFileSync(
      join(content, "OEBPS", chapter.file),
      `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="${language}" lang="${language}">
<head><title>${escape(chapter.title)}</title></head>
<body><h1>${escape(chapter.title)}</h1>
${chapter.paragraphs.map((paragraph) => `<p>${escape(paragraph)}</p>`).join("\n")}
</body></html>`,
    );
  }
  writeFileSync(
    join(content, "OEBPS/nav.xhtml"),
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="${language}">
<head><title>Contents</title></head>
<body><nav epub:type="toc"><ol>
${chapters.map((chapter) => `<li><a href="${chapter.file}">${escape(chapter.title)}</a></li>`).join("\n")}
</ol></nav></body></html>`,
  );
  const identifier = `urn:readaware-e2e:${Buffer.from(`${spec.title}\u0000${spec.author}`).toString("hex")}`;
  writeFileSync(
    join(content, "OEBPS/content.opf"),
    `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="id">${escape(identifier)}</dc:identifier>
    <dc:title>${escape(spec.title)}</dc:title>
    <dc:creator>${escape(spec.author)}</dc:creator>
    <dc:language>${language}</dc:language>
    <meta property="dcterms:modified">2026-01-01T00:00:00Z</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
${chapters.map((chapter, index) => `    <item id="c${index + 1}" href="${chapter.file}" media-type="application/xhtml+xml"/>`).join("\n")}
  </manifest>
  <spine>
${chapters.map((_, index) => `    <itemref idref="c${index + 1}"/>`).join("\n")}
  </spine>
</package>`,
  );
  const file = join(root, `${spec.title.replace(/[^\w-]+/g, "-").slice(0, 60) || "book"}.epub`);
  // The mimetype entry comes first and uncompressed, as EPUB requires.
  zip(["-X0", file, "mimetype"], content);
  zip(["-Xr9D", file, "META-INF", "OEBPS"], content);
  return file;
}

function zip(args: string[], cwd: string): void {
  const result = Bun.spawnSync(["zip", "-q", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`zip ${args.join(" ")} failed: ${result.stderr.toString()}`);
}
