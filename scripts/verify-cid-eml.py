"""Check an exported local mail sample with an independent MIME parser."""

import sys
from email import policy
from email.parser import BytesParser
from html.parser import HTMLParser
from pathlib import Path


class Images(HTMLParser):
    def __init__(self):
        super().__init__()
        self.sources = []

    def handle_starttag(self, tag, attrs):
        if tag == "img":
            self.sources.append(dict(attrs).get("src", ""))


def verify(raw):
    message = BytesParser(policy=policy.default).parsebytes(raw)
    assert not any(part.defects for part in message.walk()), "Invalid MIME"
    assert "Bcc" not in message, "Private recipients leaked into MIME headers"
    related = [part for part in message.walk() if part.get_content_type() == "multipart/related"]
    assert len(related) == 1, "Expected one related container"
    container = related[0]
    assert container.get_param("type") == container.get_payload(0).get_content_type()
    body = container.get_body(preferencelist=("html",))
    assert body and message.get_body(preferencelist=("plain",)), "Missing body alternative"
    images = Images()
    images.feed(body.get_content())
    assert images.sources and all(src.startswith("cid:") for src in images.sources)
    parts = {}
    for part in container.iter_parts():
        if part.get_content_maintype() == "image":
            assert part.get_content_disposition() == "inline"
            cid = str(part["Content-ID"]).strip("<>")
            assert cid and cid not in parts and part.get_payload(decode=True)
            parts[cid] = part
    assert {src[4:] for src in images.sources} == set(parts), "CID references do not match parts"
    return message, parts


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python3 scripts/verify-cid-eml.py <local-example.eml>")
    _, parts = verify(Path(sys.argv[1]).read_bytes())
    print(f"PASS: CID references match {len(parts)} inline MIME image(s); no external image URLs")
